import { describe, expect, it } from "vitest";
import { createDsqlDataStore } from "../src/server/db/dsqlDataStore.js";
import type { DsqlPoolLike } from "../src/server/db/dsqlPool.js";
import {
  withDsqlTransaction,
  type DsqlTransactionClient,
  type DsqlTransactionPool,
} from "../src/server/db/dsqlTransaction.js";
import {
  parseSnapshotBuffer,
  serializeSnapshotGz,
} from "../src/server/db/snapshot.js";
import { openSqliteDataStore } from "../src/server/db/sqliteDataStore.js";

describe("Aurora DSQL OCC transaction helper", () => {
  it("retries 40001 / OC000 / OC001 errors with jittered backoff and succeeds", async () => {
    let attempts = 0;
    const sleeps: number[] = [];
    const releases: Array<boolean | Error | undefined> = [];
    const retries: Array<{ attempt: number; reason: string }> = [];

    const pool: DsqlTransactionPool = {
      async connect(): Promise<DsqlTransactionClient> {
        return {
          async query(text) {
            if (text === "COMMIT" && attempts < 3) {
              const err = new Error("OC000: optimistic concurrency conflict");
              (err as { code?: string }).code = "40001";
              throw err;
            }
            return { rows: [], rowCount: 0 } as never;
          },
          release(evict) {
            releases.push(evict);
          },
        };
      },
    };

    const result = await withDsqlTransaction(
      pool,
      async () => {
        attempts += 1;
        return "committed";
      },
      {
        maxRetries: 5,
        baseDelayMs: 25,
        maxDelayMs: 1000,
        random: () => 0.5,
        sleep: async (ms) => {
          sleeps.push(ms);
        },
        onRetry: (attempt, reason) => retries.push({ attempt, reason }),
      }
    );

    expect(result).toBe("committed");
    expect(attempts).toBe(3);
    expect(sleeps).toEqual([12, 25]);
    expect(retries).toEqual([
      { attempt: 1, reason: "40001" },
      { attempt: 2, reason: "40001" },
    ]);
    expect(releases).toEqual([false, false, false]);
  });

  it("evicts broken sockets on 08006 / ECONNRESET and does not retry non-retryable errors", async () => {
    let calls = 0;
    const releases: Array<boolean | Error | undefined> = [];

    const socketPool: DsqlTransactionPool = {
      async connect(): Promise<DsqlTransactionClient> {
        return {
          async query(text) {
            if (text === "BEGIN") return { rows: [] } as never;
            calls += 1;
            if (calls === 1) {
              const err = new Error("Connection terminated unexpectedly");
              (err as { code?: string }).code = "08006";
              throw err;
            }
            return { rows: [] } as never;
          },
          release(evict) {
            releases.push(evict);
          },
        };
      },
    };

    const out = await withDsqlTransaction(socketPool, async () => "ok", {
      sleep: async () => undefined,
    });
    expect(out).toBe("ok");
    expect(releases).toEqual([true, false]);

    let nonRetryCalls = 0;
    let rolledBack = false;
    const nonRetryPool: DsqlTransactionPool = {
      async connect(): Promise<DsqlTransactionClient> {
        return {
          async query(text) {
            if (text === "ROLLBACK") rolledBack = true;
            return { rows: [] } as never;
          },
          release() {},
        };
      },
    };

    await expect(
      withDsqlTransaction(
        nonRetryPool,
        async () => {
          nonRetryCalls += 1;
          const err = new Error("null value violates not-null constraint");
          (err as { code?: string }).code = "23502";
          throw err;
        },
        { sleep: async () => undefined }
      )
    ).rejects.toThrow(/not-null/);
    expect(nonRetryCalls).toBe(1);
    expect(rolledBack).toBe(true);
  });
});

describe("DsqlDataStore SQL & integrity guarantees", () => {
  it("uses ::int casts, retries 23505 slug/seq collisions, chunks deletes <= 500 rows without ctid, and syncs kb_search_tokens", async () => {
    const executed: Array<{ sql: string; params?: unknown[] }> = [];
    let topicInsertAttempts = 0;
    let messageInsertAttempts = 0;
    let bigChunkFetchCalls = 0;

    const mockPool: DsqlPoolLike = {
      async query(text, values) {
        executed.push({ sql: text, params: values });
        if (text.includes("FROM topics") && text.includes("COUNT(*)::int")) {
          return { rows: [{ total: 2, active: 1, mastered: 1 }] } as never;
        }
        if (text.includes("FROM flashcards") && text.includes("COUNT(*)::int")) {
          return { rows: [{ count: 3 }] } as never;
        }
        if (text.includes("FROM subskills") && text.includes("COUNT(*)::int")) {
          return { rows: [{ count: 1 }] } as never;
        }
        if (text.includes("FROM kb_entries") && text.includes("COUNT(*)::int")) {
          return { rows: [{ count: 1 }] } as never;
        }
        if (text.includes("FROM kb_suggestions") && text.includes("COUNT(*)::int")) {
          return { rows: [{ count: 2 }] } as never;
        }
        if (text.includes("SELECT id FROM topics WHERE id = $1")) {
          return { rows: [{ id: "topic-big" }] } as never;
        }
        if (text.includes("SELECT id FROM kb_entries WHERE topic_id = $1")) {
          return { rows: [] } as never;
        }
        if (text.includes("SELECT id FROM messages WHERE") || text.includes("SELECT m.id FROM messages")) {
          bigChunkFetchCalls += 1;
          if (bigChunkFetchCalls === 1) {
            return {
              rows: Array.from({ length: 500 }, (_, i) => ({ id: `m-${i}` })),
            } as never;
          }
          if (bigChunkFetchCalls === 2) {
            return {
              rows: Array.from({ length: 120 }, (_, i) => ({ id: `m-${500 + i}` })),
            } as never;
          }
          return { rows: [] } as never;
        }
        if (text.includes("FROM kb_search_tokens st")) {
          return {
            rows: [
              {
                entry_id: "entry-1",
                entry_type: "concept",
                subtype: null,
                slug: "btree-lookup",
                title: "B-Tree Indexing",
                short_description: "Logarithmic lookup in PostgreSQL.",
                topic_id: "topic-1",
                search_text: "Logarithmic lookup in PostgreSQL.",
                rank_score: 7.5,
              },
            ],
          } as never;
        }
        if (text.includes("ILIKE")) {
          return {
            rows: [
              {
                entry_id: "entry-2",
                entry_type: "reference",
                subtype: "command",
                slug: "ipv6-loopback",
                title: "IPv6 Loopback",
                short_description: "Use ::1 for loopback",
                topic_id: null,
                search_text: "Use ::1 for loopback",
              },
            ],
          } as never;
        }
        return { rows: [], rowCount: 1 } as never;
      },
      async connect() {
        return {
          async query(text, values) {
            executed.push({ sql: text, params: values });
            if (text.includes("INSERT INTO topics")) {
              topicInsertAttempts += 1;
              if (topicInsertAttempts === 1) {
                const err = new Error("duplicate slug");
                (err as { code?: string }).code = "23505";
                throw err;
              }
            }
            if (text.includes("SELECT (COALESCE(MAX(seq), 0)::int + 1)")) {
              return { rows: [{ next_seq: 4 }] } as never;
            }
            if (text.includes("INSERT INTO messages")) {
              messageInsertAttempts += 1;
              if (messageInsertAttempts === 1) {
                const err = new Error("duplicate seq");
                (err as { code?: string }).code = "23505";
                throw err;
              }
            }
            if (text.includes("SELECT * FROM kb_entries WHERE id = $1")) {
              return {
                rows: [
                  {
                    id: "entry-1",
                    topic_id: "topic-1",
                    entry_type: "concept",
                    subtype: null,
                    slug: "btree-lookup",
                    title: "B-Tree Indexing",
                    short_description: "Logarithmic lookup.",
                    applies_to_json: '["PostgreSQL 16"]',
                    body_json: "{}",
                    search_text: "Logarithmic lookup",
                    status: "published",
                    confidence: 0.9,
                    source_session_ids_json: "[]",
                    source_card_ids_json: "[]",
                    user_edited: 0,
                    last_synthesized_at: "2026-01-01T00:00:00.000Z",
                    created_at: "2026-01-01T00:00:00.000Z",
                    updated_at: "2026-01-01T00:00:00.000Z",
                  },
                ],
              } as never;
            }
            return { rows: [], rowCount: 1 } as never;
          },
          release() {},
        };
      },
      async end() {},
    };

    const store = createDsqlDataStore({
      pool: mockPool,
      txOptions: { sleep: async () => undefined },
    });

    const counts = await store.getWorkspaceOverviewCounts("2026-01-01T00:00:00.000Z");
    expect(counts.topicsCount).toBe(2);
    expect(
      executed.some((q) => q.sql.includes("COUNT(*)::int"))
    ).toBe(true);

    const createdTopic = await store.createTopic({
      title: "Consensus",
      targetLevel: 4,
    });
    expect(topicInsertAttempts).toBe(2);
    expect(createdTopic.slug).toContain("consensus-");

    const msg = await store.appendMessage({
      sessionId: "sess-1",
      role: "user",
      content: "Hello",
    });
    expect(messageInsertAttempts).toBe(2);
    expect(msg.seq).toBe(4);

    // Typed KB entry upsert updates kb_search_tokens transactionally & records revision
    await store.upsertKbEntry({
      id: "entry-1",
      topicId: "topic-1",
      entryType: "concept",
      slug: "btree-lookup",
      title: "B-Tree Indexing",
      shortDescription: "Logarithmic lookup in PostgreSQL.",
      appliesToJson: '["PostgreSQL 16"]',
      bodyJson: JSON.stringify({
        oneSentence: "Balanced search tree.",
        mentalModel: "Sorted directory tree.",
        howItWorksMarkdown: "Logarithmic lookup in PostgreSQL.",
        flowSteps: [],
        misconceptions: [],
        whyItMatters: "Range scans.",
        callouts: [],
        checkYourself: [],
      }),
      searchText: "Logarithmic lookup in PostgreSQL.",
      subskillLinks: [{ subskillId: "sub-1", topicId: "topic-1", sortOrder: 1 }],
    });
    expect(
      executed.some((q) =>
        q.sql.includes("DELETE FROM kb_search_tokens WHERE entry_id = $1")
      )
    ).toBe(true);
    expect(
      executed.some((q) => q.sql.includes("INSERT INTO kb_search_tokens"))
    ).toBe(true);

    const hits = await store.searchKbEntries("PostgreSQL ind");
    expect(hits[0]?.slug).toBe("btree-lookup");
    expect(
      executed.some((q) => q.sql.includes("st.token >= $") && q.sql.includes("st.token < $"))
    ).toBe(true);

    const symHits = await store.searchKbEntries("::1");
    expect(symHits[0]?.slug).toBe("ipv6-loopback");

    // Chunked leaf-to-root delete <= 500 rows/tx and zero ctid
    const deleted = await store.deleteTopic("topic-big");
    expect(deleted).toBe(true);
    const deleteMsgQueries = executed.filter((q) =>
      q.sql.startsWith("DELETE FROM messages WHERE id = ANY")
    );
    expect(deleteMsgQueries.length).toBe(2);
    expect((deleteMsgQueries[0]?.params?.[0] as string[]).length).toBe(500);
    expect((deleteMsgQueries[1]?.params?.[0] as string[]).length).toBe(120);
    expect(executed.some((q) => /\bctid\b/i.test(q.sql))).toBe(false);
  });

  it("detaches owned kb_entries by default on deleteTopic and deletes them only when deleteKbEntries is true", async () => {
    const executed: Array<{ sql: string; params?: unknown[] }> = [];
    let detachListedOnce = false;
    let wipeListedOnce = false;

    const mockPool: DsqlPoolLike = {
      async query(text, values) {
        executed.push({ sql: text, params: values });
        if (text.includes("SELECT id FROM topics WHERE id = $1")) {
          return { rows: [{ id: values?.[0] }] } as never;
        }
        if (
          text.includes("SELECT id FROM kb_entries WHERE topic_id = $1 LIMIT")
        ) {
          const topicId = values?.[0];
          if (topicId === "topic-detach" && !detachListedOnce) {
            detachListedOnce = true;
            return { rows: [{ id: "entry-keep-1" }] } as never;
          }
          if (topicId === "topic-wipe" && !wipeListedOnce) {
            wipeListedOnce = true;
            return { rows: [{ id: "entry-drop-1" }] } as never;
          }
          return { rows: [] } as never;
        }
        if (text.includes("SELECT id FROM kb_entries WHERE topic_id = $1")) {
          return { rows: [{ id: "entry-drop-1" }] } as never;
        }
        if (text.includes("FROM kb_search_tokens")) {
          return {
            rows: [{ token: "route", entry_id: "entry-drop-1" }],
          } as never;
        }
        if (text.includes("FROM kb_entry_revisions")) {
          return { rows: [{ id: "rev-1" }] } as never;
        }
        if (text.includes("FROM kb_entry_links")) {
          return {
            rows: [
              {
                from_entry_id: "entry-drop-1",
                to_entry_id: "entry-shared-1",
                relation: "uses",
              },
            ],
          } as never;
        }
        if (text.includes("FROM kb_suggestions WHERE target_entry_id")) {
          return { rows: [{ id: "sugg-1" }] } as never;
        }
        return { rows: [] } as never;
      },
      async connect() {
        return {
          async query(text, values) {
            executed.push({ sql: text, params: values });
            return { rows: [], rowCount: 1 } as never;
          },
          release() {},
        };
      },
      async end() {},
    };

    const store = createDsqlDataStore({
      pool: mockPool,
      txOptions: { sleep: async () => undefined },
    });

    expect(await store.deleteTopic("topic-detach")).toBe(true);
    expect(
      executed.some(
        (q) =>
          q.sql.includes("UPDATE kb_entries SET topic_id = NULL WHERE id = ANY($1)") &&
          Array.isArray(q.params?.[0]) &&
          (q.params?.[0] as string[]).includes("entry-keep-1")
      )
    ).toBe(true);
    expect(
      executed.some((q) => q.sql.startsWith("DELETE FROM kb_entries"))
    ).toBe(false);

    executed.length = 0;
    expect(
      await store.deleteTopic("topic-wipe", { deleteKbEntries: true })
    ).toBe(true);
    expect(
      executed.some((q) => q.sql.includes("DELETE FROM kb_search_tokens"))
    ).toBe(true);
    expect(
      executed.some((q) => q.sql.includes("DELETE FROM kb_entry_revisions"))
    ).toBe(true);
    expect(
      executed.some((q) => q.sql.includes("DELETE FROM kb_entry_links"))
    ).toBe(true);
    expect(
      executed.some((q) =>
        q.sql.includes("UPDATE kb_suggestions SET target_entry_id = NULL")
      )
    ).toBe(true);
    expect(
      executed.some((q) => q.sql.startsWith("DELETE FROM kb_entries"))
    ).toBe(true);
  });
});

describe("SqliteDataStore & portable .json.gz snapshot roundtrip", () => {
  it("exports non-secret tables to .json.gz (excluding api_key_*) and imports into a clean store", async () => {
    const source = await openSqliteDataStore(":memory:");
    const target = await openSqliteDataStore(":memory:");

    try {
      await source.applySettingsUpdates([
        { key: "theme_slug", value: "neutral" },
        { key: "api_key_gemini", value: "AIzaSyTopSecretDoNotExport" },
      ]);

      const topic = await source.createTopic({
        title: "Aurora DSQL",
        targetLevel: 5,
      });
      const [sub] = await source.upsertSubskills(topic.id, [
        { sortOrder: 1, title: "OCC Retries", level: 4 },
      ]);
      if (!sub) throw new Error("Expected subskill to be created");
      const session = await source.createSession(topic.id, sub.id);
      await source.appendMessage({
        sessionId: session.id,
        role: "user",
        content: "Why does SQLSTATE 40001 happen?",
      });
      await source.createFlashcards([
        {
          topicId: topic.id,
          subskillId: sub.id,
          sourceSessionId: session.id,
          cardType: "why_reasoning",
          front: "Why retry 40001?",
          back: "Optimistic concurrency conflict.",
          status: "active",
        },
      ]);
      const entry = await source.upsertKbEntry({
        topicId: topic.id,
        entryType: "concept",
        subtype: null,
        slug: "occ-retries",
        title: "How Aurora DSQL Handles OCC Retries",
        shortDescription: "Optimistic concurrency conflicts require retryable transactions.",
        appliesToJson: '["Aurora DSQL"]',
        bodyJson: JSON.stringify({
          oneSentence: "Aurora DSQL uses optimistic concurrency control without locks.",
          mentalModel: "First committer wins; conflicting writers retry.",
          howItWorksMarkdown: "Retry SQLSTATE 40001 and OC000 with full-jitter backoff.",
          flowSteps: [],
          misconceptions: [],
          whyItMatters: "Never hold transactions open across LLM calls.",
          callouts: [],
          checkYourself: [],
        }),
        searchText: "Retry 40001 and OC000 with full-jitter backoff.",
        subskillLinks: [{ subskillId: sub.id, topicId: topic.id, sortOrder: 1 }],
      });
      await source.upsertKbEntry({
        id: entry.id,
        topicId: topic.id,
        entryType: "concept",
        subtype: null,
        slug: entry.slug,
        title: "How Aurora DSQL Handles OCC Retries",
        shortDescription: "Updated OCC retry guide.",
        appliesToJson: '["Aurora DSQL"]',
        bodyJson: entry.bodyJson,
        searchText: "Retry 40001 and OC000 with jittered backoff.",
        changeSummary: "Added OC000 detail",
      });
      await source.upsertKbEntry({
        topicId: null,
        entryType: "glossary",
        subtype: null,
        slug: "occ",
        title: "Optimistic Concurrency Control",
        shortDescription: "Concurrency control assuming rare conflicts at commit.",
        appliesToJson: '["Aurora DSQL"]',
        bodyJson: JSON.stringify({
          term: "Optimistic Concurrency Control",
          aliases: ["OCC"],
          definition: "Validate read/write sets at commit time instead of holding locks.",
          inContextExample: "Transactions abort with SQLSTATE 40001 on write skew.",
        }),
        searchText: "Optimistic Concurrency Control OCC 40001",
        subskillLinks: [{ subskillId: sub.id, topicId: topic.id, sortOrder: 2 }],
      });

      const snapshot = await source.exportSnapshot();
      expect(snapshot.version).toBe(2);
      expect(snapshot.kbEntries).toHaveLength(2);
      expect(
        snapshot.appSettings.some((s) => s.key.startsWith("api_key_"))
      ).toBe(false);

      const gzBuffer = serializeSnapshotGz(snapshot);
      const parsed = parseSnapshotBuffer(gzBuffer);
      expect(JSON.stringify(parsed)).not.toContain("AIzaSyTopSecretDoNotExport");

      await target.importSnapshot(parsed);

      const importedTopics = await target.listTopics();
      expect(importedTopics).toHaveLength(1);
      expect(importedTopics[0]?.title).toBe("Aurora DSQL");

      const importedSubskills = await target.listSubskillsByTopic(topic.id);
      expect(importedSubskills).toHaveLength(1);

      const searchResults = await target.searchKbEntries("OC000");
      expect(searchResults.length).toBeGreaterThan(0);
      expect(searchResults[0]?.slug).toBe(entry.slug);
    } finally {
      await source.close();
      await target.close();
    }
  });
});
