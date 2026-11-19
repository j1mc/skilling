import { randomUUID } from "node:crypto";
import type {
  CardStatus,
  CardType,
  CreateTopicInput,
  FsrsState,
  KbRevisionTrigger,
  SessionStatus,
  SubskillKbStatus,
  TopicSummary,
  TutorPhase,
} from "../../shared/contracts.js";
import { indexDocumentTokens, parseSearchQuery } from "../kb/searchTokenizer.js";
import { recordDsqlOccRetry } from "../observability/logger.js";
import {
  type DsqlPoolLike,
} from "./dsqlPool.js";
import {
  withDsqlTransaction,
  type DsqlTransactionClient,
  type DsqlTransactionOptions,
} from "./dsqlTransaction.js";
import { stripSecretSettings } from "./snapshot.js";
import { slugifyTitle } from "./sqliteDataStore.js";
import type {
  AppendMessageInput,
  CreateFlashcardInput,
  DataStore,
  FlashcardRecord,
  KbArticleRecord,
  KbSectionRecord,
  KbSearchHit,
  MessageRecord,
  SessionRecord,
  SkillingSnapshot,
  SubskillRecord,
  UpsertKbArticleInput,
  UpsertKbSectionInput,
  UpsertSubskillInput,
  WorkspaceOverviewCounts,
} from "./types.js";

const DELETE_CHUNK_SIZE = 500;
const INSERT_CHUNK_SIZE = 200;

export interface DsqlDataStoreOptions {
  pool: DsqlPoolLike;
  ownsPool?: boolean;
  txOptions?: DsqlTransactionOptions;
}

function isUniqueViolation(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  return (err as { code?: string }).code === "23505";
}

function buildSnippet(text: string): string {
  const normalized = text.replace(/\s+/g, " ").trim();
  return normalized.length > 200 ? `${normalized.slice(0, 197)}...` : normalized;
}

interface RawTopicSummaryRow {
  id: string;
  slug: string;
  title: string;
  description: string;
  target_level: number;
  tutor_phase: TutorPhase;
  subskill_count: number;
  mastered_subskill_count: number;
  migrated_subskill_count: number;
  due_card_count: number;
  updated_at: string;
}

function mapTopicSummary(row: RawTopicSummaryRow): TopicSummary {
  return {
    id: row.id,
    slug: row.slug,
    title: row.title,
    description: row.description,
    targetLevel: Number(row.target_level),
    tutorPhase: row.tutor_phase,
    subskillCount: Number(row.subskill_count ?? 0),
    masteredSubskillCount: Number(row.mastered_subskill_count ?? 0),
    migratedSubskillCount: Number(row.migrated_subskill_count ?? 0),
    dueCardCount: Number(row.due_card_count ?? 0),
    updatedAt: row.updated_at,
  };
}

function mapSubskillRow(row: {
  id: string;
  topic_id: string;
  parent_subskill_id: string | null;
  sort_order: number;
  title: string;
  level: number;
  independent_checks: number;
  unprompted_recall_passed: number;
  kb_status: SubskillKbStatus;
  updated_at: string;
}): SubskillRecord {
  return {
    id: row.id,
    topicId: row.topic_id,
    parentSubskillId: row.parent_subskill_id,
    sortOrder: Number(row.sort_order),
    title: row.title,
    level: Number(row.level),
    independentChecks: Number(row.independent_checks),
    unpromptedRecallPassed: Number(row.unprompted_recall_passed) === 1,
    kbStatus: row.kb_status,
    updatedAt: row.updated_at,
  };
}

function mapKbArticleRow(row: {
  id: string;
  topic_id: string;
  slug: string;
  title: string;
  overview_markdown: string;
  updated_at: string;
}): KbArticleRecord {
  return {
    id: row.id,
    topicId: row.topic_id,
    slug: row.slug,
    title: row.title,
    overviewMarkdown: row.overview_markdown,
    updatedAt: row.updated_at,
  };
}

function mapKbSectionRow(row: {
  id: string;
  article_id: string;
  subskill_id: string | null;
  sort_order: number;
  title: string;
  body_markdown: string;
  pitfalls_markdown: string;
  source_session_ids_json: string;
  source_card_ids_json: string;
  user_edited: number;
  last_synthesized_at: string | null;
  updated_at: string;
}): KbSectionRecord {
  return {
    id: row.id,
    articleId: row.article_id,
    subskillId: row.subskill_id,
    sortOrder: Number(row.sort_order),
    title: row.title,
    bodyMarkdown: row.body_markdown,
    pitfallsMarkdown: row.pitfalls_markdown,
    sourceSessionIdsJson: row.source_session_ids_json,
    sourceCardIdsJson: row.source_card_ids_json,
    userEdited: Number(row.user_edited) === 1,
    lastSynthesizedAt: row.last_synthesized_at,
    updatedAt: row.updated_at,
  };
}

const TOPIC_SUMMARY_SELECT = `
  SELECT
    t.id,
    t.slug,
    t.title,
    t.description,
    t.target_level,
    t.tutor_phase,
    t.updated_at,
    (
      SELECT COUNT(*)::int
      FROM subskills s
      WHERE s.topic_id = t.id
    ) AS subskill_count,
    (
      SELECT COUNT(*)::int
      FROM subskills s
      WHERE s.topic_id = t.id AND s.level >= t.target_level
    ) AS mastered_subskill_count,
    (
      SELECT COUNT(*)::int
      FROM subskills s
      WHERE s.topic_id = t.id AND s.kb_status = 'migrated'
    ) AS migrated_subskill_count,
    (
      SELECT COUNT(*)::int
      FROM flashcards f
      WHERE f.topic_id = t.id AND f.status = 'active' AND f.due_at <= $1
    ) AS due_card_count
  FROM topics t
`;

async function replaceDocSearchTokens(
  client: DsqlTransactionClient,
  params: {
    docId: string;
    docKind: "section" | "overview";
    articleId: string;
    sectionId: string | null;
    tokens: Array<{ token: string; score: number }>;
  }
): Promise<void> {
  await client.query("DELETE FROM kb_search_tokens WHERE doc_id = $1", [
    params.docId,
  ]);
  if (params.tokens.length === 0) {
    return;
  }

  const values: unknown[] = [];
  const placeholders: string[] = [];
  let idx = 1;
  for (const item of params.tokens) {
    placeholders.push(
      `($${idx}, $${idx + 1}, $${idx + 2}, $${idx + 3}, $${idx + 4}, $${idx + 5})`
    );
    values.push(
      item.token,
      params.docId,
      params.docKind,
      params.articleId,
      params.sectionId,
      item.score
    );
    idx += 6;
  }

  await client.query(
    `INSERT INTO kb_search_tokens (token, doc_id, doc_kind, article_id, section_id, score)
     VALUES ${placeholders.join(", ")}`,
    values
  );
}

export function createDsqlDataStore(options: DsqlDataStoreOptions): DataStore {
  const { pool, ownsPool = true } = options;

  const runTx = <T>(
    fn: (client: DsqlTransactionClient) => Promise<T>
  ): Promise<T> =>
    withDsqlTransaction(pool, fn, {
      ...options.txOptions,
      onRetry: (attempt, reason) => {
        recordDsqlOccRetry();
        options.txOptions?.onRetry?.(attempt, reason);
      },
    });

  async function deleteIdsInChunks(
    tableName: string,
    selectSql: string,
    selectParams: unknown[]
  ): Promise<number> {
    let totalDeleted = 0;
    while (true) {
      const res = await pool.query<{ id: string }>(
        `${selectSql} LIMIT ${DELETE_CHUNK_SIZE}`,
        selectParams
      );
      if (res.rows.length === 0) {
        break;
      }
      const ids = res.rows.map((r) => r.id);
      const deleted = await runTx(async (client) => {
        const delRes = await client.query(
          `DELETE FROM ${tableName} WHERE id = ANY($1)`,
          [ids]
        );
        return delRes.rowCount ?? ids.length;
      });
      totalDeleted += deleted;
      if (res.rows.length < DELETE_CHUNK_SIZE) {
        break;
      }
    }
    return totalDeleted;
  }

  async function updateColumnNullInChunks(
    tableName: string,
    columnName: string,
    whereSql: string,
    whereParams: unknown[]
  ): Promise<void> {
    while (true) {
      const res = await pool.query<{ id: string }>(
        `SELECT id FROM ${tableName} WHERE ${whereSql} LIMIT ${DELETE_CHUNK_SIZE}`,
        whereParams
      );
      if (res.rows.length === 0) {
        break;
      }
      const ids = res.rows.map((r) => r.id);
      await runTx(async (client) => {
        await client.query(
          `UPDATE ${tableName} SET ${columnName} = NULL WHERE id = ANY($1)`,
          [ids]
        );
      });
      if (res.rows.length < DELETE_CHUNK_SIZE) {
        break;
      }
    }
  }

  async function deleteSearchTokensInChunks(
    whereSql: string,
    params: unknown[]
  ): Promise<void> {
    while (true) {
      const res = await pool.query<{ token: string; doc_id: string }>(
        `SELECT token, doc_id FROM kb_search_tokens WHERE ${whereSql} LIMIT ${DELETE_CHUNK_SIZE}`,
        params
      );
      if (res.rows.length === 0) {
        break;
      }
      const pairs = res.rows;
      await runTx(async (client) => {
        const values: unknown[] = [];
        const tuples: string[] = [];
        let idx = 1;
        for (const pair of pairs) {
          tuples.push(`($${idx}, $${idx + 1})`);
          values.push(pair.token, pair.doc_id);
          idx += 2;
        }
        await client.query(
          `DELETE FROM kb_search_tokens WHERE (token, doc_id) IN (${tuples.join(", ")})`,
          values
        );
      });
      if (res.rows.length < DELETE_CHUNK_SIZE) {
        break;
      }
    }
  }

  return {
    driver: "dsql",

    async ping(): Promise<void> {
      await pool.query("SELECT 1");
    },

    async close(): Promise<void> {
      if (ownsPool) {
        await pool.end();
      }
    },

    async getSettingsMap(): Promise<Map<string, string>> {
      const res = await pool.query<{ key: string; value_json: string }>(
        "SELECT key, value_json FROM app_settings"
      );
      const map = new Map<string, string>();
      for (const row of res.rows) {
        try {
          const parsed: unknown = JSON.parse(row.value_json);
          if (typeof parsed === "string") {
            map.set(row.key, parsed);
          }
        } catch {
          // Ignore malformed entries
        }
      }
      return map;
    },

    async applySettingsUpdates(
      updates: Array<{ key: string; value: string | null }>
    ): Promise<void> {
      if (updates.length === 0) return;
      const now = new Date().toISOString();
      await runTx(async (client) => {
        for (const item of updates) {
          if (item.value === null) {
            await client.query("DELETE FROM app_settings WHERE key = $1", [
              item.key,
            ]);
          } else {
            await client.query(
              `INSERT INTO app_settings (key, value_json, updated_at)
               VALUES ($1, $2, $3)
               ON CONFLICT (key) DO UPDATE SET
                 value_json = EXCLUDED.value_json,
                 updated_at = EXCLUDED.updated_at`,
              [item.key, JSON.stringify(item.value), now]
            );
          }
        }
      });
    },

    async getWorkspaceOverviewCounts(
      nowIso: string
    ): Promise<WorkspaceOverviewCounts> {
      const [topicRes, dueRes, cohortRes, kbRes] = await Promise.all([
        pool.query<{ total: number; active: number; mastered: number }>(`
          SELECT
            COUNT(*)::int AS total,
            COALESCE(SUM(CASE WHEN tutor_phase != 'completed' THEN 1 ELSE 0 END), 0)::int AS active,
            COALESCE(SUM(CASE WHEN tutor_phase = 'completed' THEN 1 ELSE 0 END), 0)::int AS mastered
          FROM topics
        `),
        pool.query<{ count: number }>(
          `SELECT COUNT(*)::int AS count
           FROM flashcards
           WHERE status = 'active' AND due_at <= $1`,
          [nowIso]
        ),
        pool.query<{ count: number }>(
          `SELECT COUNT(*)::int AS count
           FROM subskills
           WHERE kb_status IN ('ready_to_migrate', 'update_pending')`
        ),
        pool.query<{ count: number }>(
          "SELECT COUNT(*)::int AS count FROM kb_articles"
        ),
      ]);

      const topicCounts = topicRes.rows[0];
      return {
        topicsCount: Number(topicCounts?.total ?? 0),
        activeTopicsCount: Number(topicCounts?.active ?? 0),
        masteredTopicsCount: Number(topicCounts?.mastered ?? 0),
        dueCardsCount: Number(dueRes.rows[0]?.count ?? 0),
        readyCohortsCount: Number(cohortRes.rows[0]?.count ?? 0),
        kbArticlesCount: Number(kbRes.rows[0]?.count ?? 0),
      };
    },

    async listTopics(limit = 50): Promise<TopicSummary[]> {
      const nowIso = new Date().toISOString();
      const res = await pool.query<RawTopicSummaryRow>(
        `${TOPIC_SUMMARY_SELECT} ORDER BY t.updated_at DESC LIMIT $2`,
        [nowIso, limit]
      );
      return res.rows.map(mapTopicSummary);
    },

    async getTopicById(id: string): Promise<TopicSummary | null> {
      const nowIso = new Date().toISOString();
      const res = await pool.query<RawTopicSummaryRow>(
        `${TOPIC_SUMMARY_SELECT} WHERE t.id = $2`,
        [nowIso, id]
      );
      const row = res.rows[0];
      return row ? mapTopicSummary(row) : null;
    },

    async createTopic(input: CreateTopicInput): Promise<TopicSummary> {
      const baseSlug = slugifyTitle(input.title);
      const targetLevel = input.targetLevel ?? 4;
      const description = input.description ?? "";

      for (let attempt = 0; attempt < 6; attempt += 1) {
        const id = randomUUID();
        const now = new Date().toISOString();
        try {
          const slug = await runTx(async (client) => {
            let candidate =
              attempt === 0
                ? baseSlug
                : `${baseSlug}-${randomUUID().slice(0, 8)}`;
            if (attempt === 0) {
              const existing = await client.query<{ slug: string }>(
                "SELECT slug FROM topics WHERE slug = $1",
                [baseSlug]
              );
              if (existing.rows.length > 0) {
                for (let i = 2; i < 1000; i += 1) {
                  const next = `${baseSlug}-${i}`;
                  const check = await client.query(
                    "SELECT 1 FROM topics WHERE slug = $1",
                    [next]
                  );
                  if (check.rows.length === 0) {
                    candidate = next;
                    break;
                  }
                }
              }
            }

            await client.query(
              `INSERT INTO topics (
                 id, slug, title, description, target_level, tutor_phase, created_at, updated_at
               ) VALUES ($1, $2, $3, $4, $5, 'diagnostic', $6, $7)`,
              [id, candidate, input.title, description, targetLevel, now, now]
            );
            return candidate;
          });

          return {
            id,
            slug,
            title: input.title,
            description,
            targetLevel,
            tutorPhase: "diagnostic",
            subskillCount: 0,
            masteredSubskillCount: 0,
            migratedSubskillCount: 0,
            dueCardCount: 0,
            updatedAt: now,
          };
        } catch (err) {
          if (isUniqueViolation(err) && attempt < 5) {
            continue;
          }
          throw err;
        }
      }

      throw new Error("Failed to allocate unique topic slug.");
    },

    async deleteTopic(topicId: string): Promise<boolean> {
      const existsRes = await pool.query<{ id: string }>(
        "SELECT id FROM topics WHERE id = $1",
        [topicId]
      );
      if (existsRes.rows.length === 0) {
        return false;
      }

      const articleRes = await pool.query<{ id: string }>(
        "SELECT id FROM kb_articles WHERE topic_id = $1",
        [topicId]
      );
      const articleIds = articleRes.rows.map((r) => r.id);

      if (articleIds.length > 0) {
        await deleteSearchTokensInChunks("article_id = ANY($1)", [articleIds]);

        const sectionRes = await pool.query<{ id: string }>(
          "SELECT id FROM kb_sections WHERE article_id = ANY($1)",
          [articleIds]
        );
        const sectionIds = sectionRes.rows.map((r) => r.id);
        if (sectionIds.length > 0) {
          await deleteIdsInChunks(
            "kb_revisions",
            "SELECT id FROM kb_revisions WHERE section_id = ANY($1)",
            [sectionIds]
          );
          await deleteIdsInChunks(
            "kb_sections",
            "SELECT id FROM kb_sections WHERE article_id = ANY($1)",
            [articleIds]
          );
        }
        await deleteIdsInChunks(
          "kb_articles",
          "SELECT id FROM kb_articles WHERE topic_id = $1",
          [topicId]
        );
      }

      await deleteIdsInChunks(
        "card_reviews",
        "SELECT cr.id FROM card_reviews cr JOIN flashcards f ON f.id = cr.flashcard_id WHERE f.topic_id = $1",
        [topicId]
      );
      await deleteIdsInChunks(
        "flashcards",
        "SELECT id FROM flashcards WHERE topic_id = $1",
        [topicId]
      );
      await deleteIdsInChunks(
        "misconceptions",
        "SELECT id FROM misconceptions WHERE topic_id = $1",
        [topicId]
      );
      await deleteIdsInChunks(
        "messages",
        "SELECT m.id FROM messages m JOIN sessions s ON s.id = m.session_id WHERE s.topic_id = $1",
        [topicId]
      );
      await deleteIdsInChunks(
        "sessions",
        "SELECT id FROM sessions WHERE topic_id = $1",
        [topicId]
      );

      await updateColumnNullInChunks(
        "subskills",
        "parent_subskill_id",
        "topic_id = $1 AND parent_subskill_id IS NOT NULL",
        [topicId]
      );
      await deleteIdsInChunks(
        "subskills",
        "SELECT id FROM subskills WHERE topic_id = $1",
        [topicId]
      );

      const deletedTopic = await runTx(async (client) => {
        const res = await client.query("DELETE FROM topics WHERE id = $1", [
          topicId,
        ]);
        return (res.rowCount ?? 0) > 0;
      });
      return deletedTopic;
    },

    async upsertSubskills(
      topicId: string,
      subskills: UpsertSubskillInput[]
    ): Promise<SubskillRecord[]> {
      const now = new Date().toISOString();
      return runTx(async (client) => {
        const saved: SubskillRecord[] = [];
        for (const item of subskills) {
          const id = item.id ?? randomUUID();
          const level = item.level ?? 0;
          const checks = item.independentChecks ?? 0;
          const recall = item.unpromptedRecallPassed ?? false;
          const kbStatus = item.kbStatus ?? "locked";
          const parentId = item.parentSubskillId ?? null;

          await client.query(
            `INSERT INTO subskills (
               id, topic_id, parent_subskill_id, sort_order, title, level,
               independent_checks, unprompted_recall_passed, kb_status, updated_at
             ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
             ON CONFLICT (id) DO UPDATE SET
               parent_subskill_id = EXCLUDED.parent_subskill_id,
               sort_order = EXCLUDED.sort_order,
               title = EXCLUDED.title,
               level = EXCLUDED.level,
               independent_checks = EXCLUDED.independent_checks,
               unprompted_recall_passed = EXCLUDED.unprompted_recall_passed,
               kb_status = EXCLUDED.kb_status,
               updated_at = EXCLUDED.updated_at`,
            [
              id,
              topicId,
              parentId,
              item.sortOrder,
              item.title,
              level,
              checks,
              recall ? 1 : 0,
              kbStatus,
              now,
            ]
          );

          saved.push({
            id,
            topicId,
            parentSubskillId: parentId,
            sortOrder: item.sortOrder,
            title: item.title,
            level,
            independentChecks: checks,
            unpromptedRecallPassed: recall,
            kbStatus,
            updatedAt: now,
          });
        }
        return saved;
      });
    },

    async listSubskillsByTopic(topicId: string): Promise<SubskillRecord[]> {
      const res = await pool.query<Parameters<typeof mapSubskillRow>[0]>(
        "SELECT * FROM subskills WHERE topic_id = $1 ORDER BY sort_order ASC",
        [topicId]
      );
      return res.rows.map(mapSubskillRow);
    },

    async deleteSubskill(subskillId: string): Promise<boolean> {
      const existsRes = await pool.query<{ id: string }>(
        "SELECT id FROM subskills WHERE id = $1",
        [subskillId]
      );
      if (existsRes.rows.length === 0) {
        return false;
      }

      await updateColumnNullInChunks(
        "subskills",
        "parent_subskill_id",
        "parent_subskill_id = $1",
        [subskillId]
      );
      await updateColumnNullInChunks(
        "sessions",
        "focus_subskill_id",
        "focus_subskill_id = $1",
        [subskillId]
      );
      await updateColumnNullInChunks(
        "messages",
        "subskill_id",
        "subskill_id = $1",
        [subskillId]
      );
      await updateColumnNullInChunks(
        "kb_sections",
        "subskill_id",
        "subskill_id = $1",
        [subskillId]
      );
      await updateColumnNullInChunks(
        "topics",
        "current_subskill_id",
        "current_subskill_id = $1",
        [subskillId]
      );

      await deleteIdsInChunks(
        "card_reviews",
        "SELECT cr.id FROM card_reviews cr JOIN flashcards f ON f.id = cr.flashcard_id WHERE f.subskill_id = $1",
        [subskillId]
      );
      await deleteIdsInChunks(
        "flashcards",
        "SELECT id FROM flashcards WHERE subskill_id = $1",
        [subskillId]
      );
      await deleteIdsInChunks(
        "misconceptions",
        "SELECT id FROM misconceptions WHERE subskill_id = $1",
        [subskillId]
      );

      return runTx(async (client) => {
        const res = await client.query(
          "DELETE FROM subskills WHERE id = $1",
          [subskillId]
        );
        return (res.rowCount ?? 0) > 0;
      });
    },

    async createSession(
      topicId: string,
      focusSubskillId: string | null = null
    ): Promise<SessionRecord> {
      const id = randomUUID();
      const startedAt = new Date().toISOString();
      await runTx(async (client) => {
        await client.query(
          `INSERT INTO sessions (id, topic_id, status, focus_subskill_id, started_at)
           VALUES ($1, $2, 'active', $3, $4)`,
          [id, topicId, focusSubskillId, startedAt]
        );
      });
      return {
        id,
        topicId,
        status: "active",
        focusSubskillId,
        lastExtractedMessageId: null,
        summaryMarkdown: null,
        startedAt,
        closedAt: null,
      };
    },

    async getSessionById(sessionId: string): Promise<SessionRecord | null> {
      const res = await pool.query<{
        id: string;
        topic_id: string;
        status: SessionStatus;
        focus_subskill_id: string | null;
        last_extracted_message_id: string | null;
        summary_markdown: string | null;
        started_at: string;
        closed_at: string | null;
      }>("SELECT * FROM sessions WHERE id = $1", [sessionId]);
      const row = res.rows[0];
      if (!row) return null;
      return {
        id: row.id,
        topicId: row.topic_id,
        status: row.status,
        focusSubskillId: row.focus_subskill_id,
        lastExtractedMessageId: row.last_extracted_message_id,
        summaryMarkdown: row.summary_markdown,
        startedAt: row.started_at,
        closedAt: row.closed_at,
      };
    },

    async appendMessage(input: AppendMessageInput): Promise<MessageRecord> {
      const id = input.id ?? randomUUID();
      const createdAt = new Date().toISOString();

      for (let attempt = 0; attempt < 5; attempt += 1) {
        try {
          return await runTx(async (client) => {
            const seqRes = await client.query<{ next_seq: number }>(
              "SELECT (COALESCE(MAX(seq), 0)::int + 1) AS next_seq FROM messages WHERE session_id = $1",
              [input.sessionId]
            );
            const seq = Number(seqRes.rows[0]?.next_seq ?? 1);
            await client.query(
              `INSERT INTO messages (
                 id, session_id, seq, role, content, subskill_id, tutor_phase, metadata_json, created_at
               ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
              [
                id,
                input.sessionId,
                seq,
                input.role,
                input.content,
                input.subskillId ?? null,
                input.tutorPhase ?? null,
                input.metadataJson ?? null,
                createdAt,
              ]
            );
            return {
              id,
              sessionId: input.sessionId,
              seq,
              role: input.role,
              content: input.content,
              subskillId: input.subskillId ?? null,
              tutorPhase: input.tutorPhase ?? null,
              metadataJson: input.metadataJson ?? null,
              createdAt,
            };
          });
        } catch (err) {
          if (isUniqueViolation(err) && attempt < 4) {
            continue;
          }
          throw err;
        }
      }

      throw new Error("Failed to allocate unique message sequence.");
    },

    async listMessagesBySession(sessionId: string): Promise<MessageRecord[]> {
      const res = await pool.query<{
        id: string;
        session_id: string;
        seq: number;
        role: "user" | "assistant" | "system";
        content: string;
        subskill_id: string | null;
        tutor_phase: TutorPhase | null;
        metadata_json: string | null;
        created_at: string;
      }>("SELECT * FROM messages WHERE session_id = $1 ORDER BY seq ASC", [
        sessionId,
      ]);
      return res.rows.map((r) => ({
        id: r.id,
        sessionId: r.session_id,
        seq: Number(r.seq),
        role: r.role,
        content: r.content,
        subskillId: r.subskill_id,
        tutorPhase: r.tutor_phase,
        metadataJson: r.metadata_json,
        createdAt: r.created_at,
      }));
    },

    async createFlashcards(
      cards: CreateFlashcardInput[]
    ): Promise<FlashcardRecord[]> {
      if (cards.length === 0) return [];
      const now = new Date().toISOString();
      return runTx(async (client) => {
        const created: FlashcardRecord[] = [];
        for (const card of cards) {
          const id = card.id ?? randomUUID();
          const status = card.status ?? "draft";
          const dueAt = card.dueAt ?? now;
          await client.query(
            `INSERT INTO flashcards (
               id, topic_id, subskill_id, source_session_id, card_type, front, back,
               status, fsrs_state, due_at, stability, difficulty, elapsed_days,
               scheduled_days, reps, lapses, consecutive_correct, last_review_at,
               created_at, updated_at
             ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'new', $9, 0, 0, 0, 0, 0, 0, 0, NULL, $10, $11)`,
            [
              id,
              card.topicId,
              card.subskillId,
              card.sourceSessionId,
              card.cardType,
              card.front,
              card.back,
              status,
              dueAt,
              now,
              now,
            ]
          );
          created.push({
            id,
            topicId: card.topicId,
            subskillId: card.subskillId,
            sourceSessionId: card.sourceSessionId,
            cardType: card.cardType,
            front: card.front,
            back: card.back,
            status,
            fsrsState: "new",
            dueAt,
            stability: 0,
            difficulty: 0,
            elapsedDays: 0,
            scheduledDays: 0,
            reps: 0,
            lapses: 0,
            consecutiveCorrect: 0,
            lastReviewAt: null,
            createdAt: now,
            updatedAt: now,
          });
        }
        return created;
      });
    },

    async deleteFlashcard(cardId: string): Promise<boolean> {
      return runTx(async (client) => {
        await client.query(
          "DELETE FROM card_reviews WHERE flashcard_id = $1",
          [cardId]
        );
        const res = await client.query(
          "DELETE FROM flashcards WHERE id = $1",
          [cardId]
        );
        return (res.rowCount ?? 0) > 0;
      });
    },

    async upsertKbArticle(
      input: UpsertKbArticleInput
    ): Promise<KbArticleRecord> {
      const now = new Date().toISOString();
      const txResult = await runTx(async (client) => {
        const existingRes = await client.query<
          Parameters<typeof mapKbArticleRow>[0]
        >("SELECT * FROM kb_articles WHERE topic_id = $1", [input.topicId]);
        const existing = existingRes.rows[0];

        if (existing) {
          const nextOverview =
            input.overviewMarkdown ?? existing.overview_markdown;
          const slugOnlyChange =
            existing.title === input.title &&
            existing.overview_markdown === nextOverview;

          await client.query(
            `UPDATE kb_articles
             SET slug = $1, title = $2, overview_markdown = $3, updated_at = $4
             WHERE id = $5`,
            [input.slug, input.title, nextOverview, now, existing.id]
          );

          if (!slugOnlyChange) {
            const overviewTokens = indexDocumentTokens({
              articleTitle: input.title,
              overview: nextOverview,
            });
            await replaceDocSearchTokens(client, {
              docId: `overview:${existing.id}`,
              docKind: "overview",
              articleId: existing.id,
              sectionId: null,
              tokens: overviewTokens,
            });
          }

          return {
            article: {
              id: existing.id,
              topicId: existing.topic_id,
              slug: input.slug,
              title: input.title,
              overviewMarkdown: nextOverview,
              updatedAt: now,
            },
            reindexSections: existing.title !== input.title,
          };
        }

        const id = input.id ?? randomUUID();
        const overview = input.overviewMarkdown ?? "";
        await client.query(
          `INSERT INTO kb_articles (id, topic_id, slug, title, overview_markdown, updated_at)
           VALUES ($1, $2, $3, $4, $5, $6)`,
          [id, input.topicId, input.slug, input.title, overview, now]
        );

        const overviewTokens = indexDocumentTokens({
          articleTitle: input.title,
          overview,
        });
        await replaceDocSearchTokens(client, {
          docId: `overview:${id}`,
          docKind: "overview",
          articleId: id,
          sectionId: null,
          tokens: overviewTokens,
        });

        return {
          article: {
            id,
            topicId: input.topicId,
            slug: input.slug,
            title: input.title,
            overviewMarkdown: overview,
            updatedAt: now,
          },
          reindexSections: false,
        };
      });

      if (txResult.reindexSections) {
        const secRes = await pool.query<{
          id: string;
          title: string;
          body_markdown: string;
          pitfalls_markdown: string;
        }>(
          "SELECT id, title, body_markdown, pitfalls_markdown FROM kb_sections WHERE article_id = $1",
          [txResult.article.id]
        );
        for (const sec of secRes.rows) {
          const secTokens = indexDocumentTokens({
            articleTitle: txResult.article.title,
            sectionTitle: sec.title,
            body: sec.body_markdown,
            pitfalls: sec.pitfalls_markdown,
          });
          await runTx(async (client) => {
            await replaceDocSearchTokens(client, {
              docId: `section:${sec.id}`,
              docKind: "section",
              articleId: txResult.article.id,
              sectionId: sec.id,
              tokens: secTokens,
            });
          });
        }
      }

      return txResult.article;
    },

    async upsertKbSection(
      input: UpsertKbSectionInput
    ): Promise<KbSectionRecord> {
      const now = new Date().toISOString();
      return runTx(async (client) => {
        const articleRes = await client.query<{ title: string }>(
          "SELECT title FROM kb_articles WHERE id = $1",
          [input.articleId]
        );
        const articleTitle = articleRes.rows[0]?.title ?? "";

        const existing = input.id
          ? (
              await client.query<Parameters<typeof mapKbSectionRow>[0]>(
                "SELECT * FROM kb_sections WHERE id = $1",
                [input.id]
              )
            ).rows[0]
          : undefined;

        let saved: KbSectionRecord;
        if (existing) {
          await client.query(
            `INSERT INTO kb_revisions (
               id, section_id, trigger_type, change_summary, snapshot_title,
               snapshot_body_markdown, snapshot_pitfalls_markdown, created_at
             ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
            [
              randomUUID(),
              existing.id,
              input.revisionTrigger ??
                (input.userEdited ? "user_edit" : "ai_merge"),
              input.changeSummary ?? "Section updated",
              existing.title,
              existing.body_markdown,
              existing.pitfalls_markdown,
              now,
            ]
          );

          const pitfalls = input.pitfallsMarkdown ?? existing.pitfalls_markdown;
          const sortOrder = input.sortOrder ?? existing.sort_order;
          const subskillId =
            input.subskillId !== undefined
              ? input.subskillId
              : existing.subskill_id;
          const sourceSessionIdsJson =
            input.sourceSessionIdsJson ?? existing.source_session_ids_json;
          const sourceCardIdsJson =
            input.sourceCardIdsJson ?? existing.source_card_ids_json;
          const userEdited =
            input.userEdited !== undefined
              ? input.userEdited
              : Number(existing.user_edited) === 1;
          const lastSynthesizedAt =
            input.lastSynthesizedAt !== undefined
              ? input.lastSynthesizedAt
              : existing.last_synthesized_at;

          await client.query(
            `UPDATE kb_sections
             SET subskill_id = $1, sort_order = $2, title = $3, body_markdown = $4,
                 pitfalls_markdown = $5, source_session_ids_json = $6, source_card_ids_json = $7,
                 user_edited = $8, last_synthesized_at = $9, updated_at = $10
             WHERE id = $11`,
            [
              subskillId,
              sortOrder,
              input.title,
              input.bodyMarkdown,
              pitfalls,
              sourceSessionIdsJson,
              sourceCardIdsJson,
              userEdited ? 1 : 0,
              lastSynthesizedAt,
              now,
              existing.id,
            ]
          );

          saved = {
            id: existing.id,
            articleId: existing.article_id,
            subskillId,
            sortOrder,
            title: input.title,
            bodyMarkdown: input.bodyMarkdown,
            pitfallsMarkdown: pitfalls,
            sourceSessionIdsJson,
            sourceCardIdsJson,
            userEdited,
            lastSynthesizedAt,
            updatedAt: now,
          };
        } else {
          const id = input.id ?? randomUUID();
          const pitfalls = input.pitfallsMarkdown ?? "";
          const sortOrder = input.sortOrder ?? 0;
          const subskillId = input.subskillId ?? null;
          const sourceSessionIdsJson = input.sourceSessionIdsJson ?? "[]";
          const sourceCardIdsJson = input.sourceCardIdsJson ?? "[]";
          const userEdited = input.userEdited ?? false;
          const lastSynthesizedAt = input.lastSynthesizedAt ?? null;

          await client.query(
            `INSERT INTO kb_sections (
               id, article_id, subskill_id, sort_order, title, body_markdown,
               pitfalls_markdown, source_session_ids_json, source_card_ids_json,
               user_edited, last_synthesized_at, updated_at
             ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
            [
              id,
              input.articleId,
              subskillId,
              sortOrder,
              input.title,
              input.bodyMarkdown,
              pitfalls,
              sourceSessionIdsJson,
              sourceCardIdsJson,
              userEdited ? 1 : 0,
              lastSynthesizedAt,
              now,
            ]
          );

          saved = {
            id,
            articleId: input.articleId,
            subskillId,
            sortOrder,
            title: input.title,
            bodyMarkdown: input.bodyMarkdown,
            pitfallsMarkdown: pitfalls,
            sourceSessionIdsJson,
            sourceCardIdsJson,
            userEdited,
            lastSynthesizedAt,
            updatedAt: now,
          };
        }

        const tokens = indexDocumentTokens({
          articleTitle,
          sectionTitle: saved.title,
          body: saved.bodyMarkdown,
          pitfalls: saved.pitfallsMarkdown,
        });
        await replaceDocSearchTokens(client, {
          docId: `section:${saved.id}`,
          docKind: "section",
          articleId: saved.articleId,
          sectionId: saved.id,
          tokens,
        });

        return saved;
      });
    },

    async deleteKbSection(sectionId: string): Promise<boolean> {
      const existsRes = await pool.query<{ id: string }>(
        "SELECT id FROM kb_sections WHERE id = $1",
        [sectionId]
      );
      if (existsRes.rows.length === 0) {
        return false;
      }

      await deleteSearchTokensInChunks("doc_id = $1", [
        `section:${sectionId}`,
      ]);
      await deleteIdsInChunks(
        "kb_revisions",
        "SELECT id FROM kb_revisions WHERE section_id = $1",
        [sectionId]
      );

      return runTx(async (client) => {
        const res = await client.query(
          "DELETE FROM kb_sections WHERE id = $1",
          [sectionId]
        );
        return (res.rowCount ?? 0) > 0;
      });
    },

    async restoreKbRevision(
      sectionId: string,
      revisionId: string
    ): Promise<KbSectionRecord | null> {
      const now = new Date().toISOString();
      return runTx(async (client) => {
        const revRes = await client.query<{
          id: string;
          snapshot_title: string;
          snapshot_body_markdown: string;
          snapshot_pitfalls_markdown: string;
        }>(
          "SELECT id, snapshot_title, snapshot_body_markdown, snapshot_pitfalls_markdown FROM kb_revisions WHERE id = $1 AND section_id = $2",
          [revisionId, sectionId]
        );
        const rev = revRes.rows[0];
        if (!rev) return null;

        const secRes = await client.query<Parameters<typeof mapKbSectionRow>[0]>(
          "SELECT * FROM kb_sections WHERE id = $1",
          [sectionId]
        );
        const sec = secRes.rows[0];
        if (!sec) return null;

        const articleRes = await client.query<{ title: string }>(
          "SELECT title FROM kb_articles WHERE id = $1",
          [sec.article_id]
        );
        const articleTitle = articleRes.rows[0]?.title ?? "";

        await client.query(
          `INSERT INTO kb_revisions (
             id, section_id, trigger_type, change_summary, snapshot_title,
             snapshot_body_markdown, snapshot_pitfalls_markdown, created_at
           ) VALUES ($1, $2, 'restore', $3, $4, $5, $6, $7)`,
          [
            randomUUID(),
            sectionId,
            `Restored revision ${revisionId}`,
            sec.title,
            sec.body_markdown,
            sec.pitfalls_markdown,
            now,
          ]
        );

        await client.query(
          `UPDATE kb_sections
           SET title = $1, body_markdown = $2, pitfalls_markdown = $3, updated_at = $4
           WHERE id = $5`,
          [
            rev.snapshot_title,
            rev.snapshot_body_markdown,
            rev.snapshot_pitfalls_markdown,
            now,
            sectionId,
          ]
        );

        const tokens = indexDocumentTokens({
          articleTitle,
          sectionTitle: rev.snapshot_title,
          body: rev.snapshot_body_markdown,
          pitfalls: rev.snapshot_pitfalls_markdown,
        });
        await replaceDocSearchTokens(client, {
          docId: `section:${sectionId}`,
          docKind: "section",
          articleId: sec.article_id,
          sectionId,
          tokens,
        });

        return mapKbSectionRow({
          ...sec,
          title: rev.snapshot_title,
          body_markdown: rev.snapshot_body_markdown,
          pitfalls_markdown: rev.snapshot_pitfalls_markdown,
          updated_at: now,
        });
      });
    },

    async searchKb(query: string, limit = 20): Promise<KbSearchHit[]> {
      const parsed = parseSearchQuery(query);
      if (!parsed.raw.trim()) {
        return [];
      }

      if (parsed.isSymbolOnly) {
        const res = await pool.query<{
          doc_kind: "section" | "overview";
          article_id: string;
          article_slug: string;
          article_title: string;
          section_id: string | null;
          section_title: string | null;
          body_text: string;
        }>(
          `SELECT
             'section' AS doc_kind,
             a.id AS article_id,
             a.slug AS article_slug,
             a.title AS article_title,
             s.id AS section_id,
             s.title AS section_title,
             s.body_markdown AS body_text
           FROM kb_sections s
           JOIN kb_articles a ON a.id = s.article_id
           WHERE s.title ILIKE $1 ESCAPE '\\'
              OR s.body_markdown ILIKE $1 ESCAPE '\\'
              OR s.pitfalls_markdown ILIKE $1 ESCAPE '\\'
              OR a.title ILIKE $1 ESCAPE '\\'
           UNION ALL
           SELECT
             'overview' AS doc_kind,
             a.id AS article_id,
             a.slug AS article_slug,
             a.title AS article_title,
             NULL AS section_id,
             NULL AS section_title,
             a.overview_markdown AS body_text
           FROM kb_articles a
           WHERE a.title ILIKE $1 ESCAPE '\\'
              OR a.overview_markdown ILIKE $1 ESCAPE '\\'
           LIMIT $2`,
          [parsed.escapedLikePattern, limit]
        );

        return res.rows.map((row) => ({
          docKind: row.doc_kind,
          articleId: row.article_id,
          articleSlug: row.article_slug,
          articleTitle: row.article_title,
          sectionId: row.section_id,
          sectionTitle: row.section_title,
          snippet: buildSnippet(row.body_text),
          score: 1,
        }));
      }

      const conditions: string[] = [];
      const params: unknown[] = [];

      if (parsed.exactTokens.length > 0) {
        params.push(parsed.exactTokens);
        conditions.push(`st.token = ANY($${params.length})`);
      }

      if (parsed.trailingPrefix) {
        const lowerIdx = params.length + 1;
        const upperIdx = params.length + 2;
        params.push(parsed.trailingPrefix.lower, parsed.trailingPrefix.upper);
        conditions.push(`(st.token >= $${lowerIdx} AND st.token < $${upperIdx})`);
      }

      if (conditions.length === 0) {
        return [];
      }

      params.push(limit);
      const limitIdx = params.length;

      const res = await pool.query<{
        doc_kind: "section" | "overview";
        article_id: string;
        article_slug: string;
        article_title: string;
        section_id: string | null;
        section_title: string | null;
        body_text: string;
        rank_score: number;
      }>(
        `SELECT
           st.doc_kind,
           st.article_id,
           a.slug AS article_slug,
           a.title AS article_title,
           st.section_id,
           s.title AS section_title,
           COALESCE(s.body_markdown, a.overview_markdown) AS body_text,
           (SUM(st.score) * (1.0 + 0.25 * COUNT(DISTINCT st.token)::int)) AS rank_score
         FROM kb_search_tokens st
         JOIN kb_articles a ON a.id = st.article_id
         LEFT JOIN kb_sections s ON s.id = st.section_id
         WHERE ${conditions.join(" OR ")}
         GROUP BY st.doc_id, st.doc_kind, st.article_id, a.slug, a.title,
                  st.section_id, s.title, s.body_markdown, a.overview_markdown
         ORDER BY rank_score DESC
         LIMIT $${limitIdx}`,
        params
      );

      return res.rows.map((row) => ({
        docKind: row.doc_kind,
        articleId: row.article_id,
        articleSlug: row.article_slug,
        articleTitle: row.article_title,
        sectionId: row.section_id,
        sectionTitle: row.section_title,
        snippet: buildSnippet(row.body_text),
        score: Number(row.rank_score ?? 0),
      }));
    },

    async exportSnapshot(): Promise<SkillingSnapshot> {
      const [
        topicsRes,
        subskillsRes,
        sessionsRes,
        messagesRes,
        misconceptionsRes,
        flashcardsRes,
        cardReviewsRes,
        articlesRes,
        sectionsRes,
        revisionsRes,
        settingsRes,
      ] = await Promise.all([
        pool.query<{
          id: string;
          slug: string;
          title: string;
          description: string;
          target_level: 4 | 5;
          tutor_phase: TutorPhase;
          current_subskill_id: string | null;
          difficulty_bias: number;
          created_at: string;
          updated_at: string;
        }>("SELECT * FROM topics ORDER BY created_at ASC"),
        pool.query<Parameters<typeof mapSubskillRow>[0]>(
          "SELECT * FROM subskills ORDER BY topic_id ASC, sort_order ASC"
        ),
        pool.query<{
          id: string;
          topic_id: string;
          status: SessionStatus;
          focus_subskill_id: string | null;
          last_extracted_message_id: string | null;
          summary_markdown: string | null;
          started_at: string;
          closed_at: string | null;
        }>("SELECT * FROM sessions ORDER BY started_at ASC"),
        pool.query<{
          id: string;
          session_id: string;
          seq: number;
          role: "user" | "assistant" | "system";
          content: string;
          subskill_id: string | null;
          tutor_phase: TutorPhase | null;
          metadata_json: string | null;
          created_at: string;
        }>("SELECT * FROM messages ORDER BY session_id ASC, seq ASC"),
        pool.query<{
          id: string;
          topic_id: string;
          subskill_id: string;
          session_id: string;
          description: string;
          resolved: number;
          created_at: string;
          resolved_at: string | null;
        }>("SELECT * FROM misconceptions ORDER BY created_at ASC"),
        pool.query<{
          id: string;
          topic_id: string;
          subskill_id: string;
          source_session_id: string;
          card_type: CardType;
          front: string;
          back: string;
          status: CardStatus;
          fsrs_state: FsrsState;
          due_at: string;
          stability: number;
          difficulty: number;
          elapsed_days: number;
          scheduled_days: number;
          reps: number;
          lapses: number;
          consecutive_correct: number;
          last_review_at: string | null;
          created_at: string;
          updated_at: string;
        }>("SELECT * FROM flashcards ORDER BY created_at ASC"),
        pool.query<{
          id: string;
          flashcard_id: string;
          rating: 1 | 2 | 3 | 4;
          elapsed_ms: number | null;
          state_before: FsrsState;
          state_after: FsrsState;
          stability_after: number;
          difficulty_after: number;
          reviewed_at: string;
        }>("SELECT * FROM card_reviews ORDER BY reviewed_at ASC"),
        pool.query<Parameters<typeof mapKbArticleRow>[0]>(
          "SELECT * FROM kb_articles ORDER BY updated_at ASC"
        ),
        pool.query<Parameters<typeof mapKbSectionRow>[0]>(
          "SELECT * FROM kb_sections ORDER BY article_id ASC, sort_order ASC"
        ),
        pool.query<{
          id: string;
          section_id: string;
          trigger_type: KbRevisionTrigger;
          change_summary: string;
          snapshot_title: string;
          snapshot_body_markdown: string;
          snapshot_pitfalls_markdown: string;
          created_at: string;
        }>("SELECT * FROM kb_revisions ORDER BY created_at ASC"),
        pool.query<{
          key: string;
          value_json: string;
          updated_at: string;
        }>(
          "SELECT key, value_json, updated_at FROM app_settings WHERE key NOT LIKE 'api_key_%' ORDER BY key ASC"
        ),
      ]);

      return {
        version: 1,
        exportedAt: new Date().toISOString(),
        topics: topicsRes.rows.map((r) => ({
          id: r.id,
          slug: r.slug,
          title: r.title,
          description: r.description,
          targetLevel: Number(r.target_level) as 4 | 5,
          tutorPhase: r.tutor_phase,
          currentSubskillId: r.current_subskill_id,
          difficultyBias: Number(r.difficulty_bias),
          createdAt: r.created_at,
          updatedAt: r.updated_at,
        })),
        subskills: subskillsRes.rows.map(mapSubskillRow),
        sessions: sessionsRes.rows.map((r) => ({
          id: r.id,
          topicId: r.topic_id,
          status: r.status,
          focusSubskillId: r.focus_subskill_id,
          lastExtractedMessageId: r.last_extracted_message_id,
          summaryMarkdown: r.summary_markdown,
          startedAt: r.started_at,
          closedAt: r.closed_at,
        })),
        messages: messagesRes.rows.map((r) => ({
          id: r.id,
          sessionId: r.session_id,
          seq: Number(r.seq),
          role: r.role,
          content: r.content,
          subskillId: r.subskill_id,
          tutorPhase: r.tutor_phase,
          metadataJson: r.metadata_json,
          createdAt: r.created_at,
        })),
        misconceptions: misconceptionsRes.rows.map((r) => ({
          id: r.id,
          topicId: r.topic_id,
          subskillId: r.subskill_id,
          sessionId: r.session_id,
          description: r.description,
          resolved: Number(r.resolved) === 1,
          createdAt: r.created_at,
          resolvedAt: r.resolved_at,
        })),
        flashcards: flashcardsRes.rows.map((r) => ({
          id: r.id,
          topicId: r.topic_id,
          subskillId: r.subskill_id,
          sourceSessionId: r.source_session_id,
          cardType: r.card_type,
          front: r.front,
          back: r.back,
          status: r.status,
          fsrsState: r.fsrs_state,
          dueAt: r.due_at,
          stability: Number(r.stability),
          difficulty: Number(r.difficulty),
          elapsedDays: Number(r.elapsed_days),
          scheduledDays: Number(r.scheduled_days),
          reps: Number(r.reps),
          lapses: Number(r.lapses),
          consecutiveCorrect: Number(r.consecutive_correct),
          lastReviewAt: r.last_review_at,
          createdAt: r.created_at,
          updatedAt: r.updated_at,
        })),
        cardReviews: cardReviewsRes.rows.map((r) => ({
          id: r.id,
          flashcardId: r.flashcard_id,
          rating: Number(r.rating) as 1 | 2 | 3 | 4,
          elapsedMs: r.elapsed_ms !== null ? Number(r.elapsed_ms) : null,
          stateBefore: r.state_before,
          stateAfter: r.state_after,
          stabilityAfter: Number(r.stability_after),
          difficultyAfter: Number(r.difficulty_after),
          reviewedAt: r.reviewed_at,
        })),
        kbArticles: articlesRes.rows.map(mapKbArticleRow),
        kbSections: sectionsRes.rows.map(mapKbSectionRow),
        kbRevisions: revisionsRes.rows.map((r) => ({
          id: r.id,
          sectionId: r.section_id,
          triggerType: r.trigger_type,
          changeSummary: r.change_summary,
          snapshotTitle: r.snapshot_title,
          snapshotBodyMarkdown: r.snapshot_body_markdown,
          snapshotPitfallsMarkdown: r.snapshot_pitfalls_markdown,
          createdAt: r.created_at,
        })),
        appSettings: stripSecretSettings(
          settingsRes.rows.map((r) => ({
            key: r.key,
            valueJson: r.value_json,
            updatedAt: r.updated_at,
          }))
        ),
      };
    },

    async importSnapshot(snapshot: SkillingSnapshot): Promise<void> {
      const safeSettings = stripSecretSettings(snapshot.appSettings);

      await deleteSearchTokensInChunks("TRUE", []);
      await deleteIdsInChunks("kb_revisions", "SELECT id FROM kb_revisions", []);
      await deleteIdsInChunks("kb_sections", "SELECT id FROM kb_sections", []);
      await deleteIdsInChunks("kb_articles", "SELECT id FROM kb_articles", []);
      await deleteIdsInChunks("card_reviews", "SELECT id FROM card_reviews", []);
      await deleteIdsInChunks("flashcards", "SELECT id FROM flashcards", []);
      await deleteIdsInChunks(
        "misconceptions",
        "SELECT id FROM misconceptions",
        []
      );
      await deleteIdsInChunks("messages", "SELECT id FROM messages", []);
      await deleteIdsInChunks("sessions", "SELECT id FROM sessions", []);
      await deleteIdsInChunks("subskills", "SELECT id FROM subskills", []);
      await deleteIdsInChunks("topics", "SELECT id FROM topics", []);
      await runTx(async (client) => {
        await client.query("DELETE FROM app_settings");
      });

      const insertChunked = async <T>(
        items: T[],
        insertFn: (client: DsqlTransactionClient, chunk: T[]) => Promise<void>
      ) => {
        for (let i = 0; i < items.length; i += INSERT_CHUNK_SIZE) {
          const chunk = items.slice(i, i + INSERT_CHUNK_SIZE);
          await runTx((client) => insertFn(client, chunk));
        }
      };

      await insertChunked(snapshot.topics, async (client, chunk) => {
        for (const t of chunk) {
          await client.query(
            `INSERT INTO topics (
               id, slug, title, description, target_level, tutor_phase,
               current_subskill_id, difficulty_bias, created_at, updated_at
             ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
            [
              t.id,
              t.slug,
              t.title,
              t.description,
              t.targetLevel,
              t.tutorPhase,
              t.currentSubskillId,
              t.difficultyBias,
              t.createdAt,
              t.updatedAt,
            ]
          );
        }
      });

      await insertChunked(snapshot.subskills, async (client, chunk) => {
        for (const s of chunk) {
          await client.query(
            `INSERT INTO subskills (
               id, topic_id, parent_subskill_id, sort_order, title, level,
               independent_checks, unprompted_recall_passed, kb_status, updated_at
             ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
            [
              s.id,
              s.topicId,
              s.parentSubskillId,
              s.sortOrder,
              s.title,
              s.level,
              s.independentChecks,
              s.unpromptedRecallPassed ? 1 : 0,
              s.kbStatus,
              s.updatedAt,
            ]
          );
        }
      });

      await insertChunked(snapshot.sessions, async (client, chunk) => {
        for (const s of chunk) {
          await client.query(
            `INSERT INTO sessions (
               id, topic_id, status, focus_subskill_id, last_extracted_message_id,
               summary_markdown, started_at, closed_at
             ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
            [
              s.id,
              s.topicId,
              s.status,
              s.focusSubskillId,
              s.lastExtractedMessageId,
              s.summaryMarkdown,
              s.startedAt,
              s.closedAt,
            ]
          );
        }
      });

      await insertChunked(snapshot.messages, async (client, chunk) => {
        for (const m of chunk) {
          await client.query(
            `INSERT INTO messages (
               id, session_id, seq, role, content, subskill_id, tutor_phase, metadata_json, created_at
             ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
            [
              m.id,
              m.sessionId,
              m.seq,
              m.role,
              m.content,
              m.subskillId,
              m.tutorPhase,
              m.metadataJson,
              m.createdAt,
            ]
          );
        }
      });

      await insertChunked(snapshot.misconceptions, async (client, chunk) => {
        for (const m of chunk) {
          await client.query(
            `INSERT INTO misconceptions (
               id, topic_id, subskill_id, session_id, description, resolved, created_at, resolved_at
             ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
            [
              m.id,
              m.topicId,
              m.subskillId,
              m.sessionId,
              m.description,
              m.resolved ? 1 : 0,
              m.createdAt,
              m.resolvedAt,
            ]
          );
        }
      });

      await insertChunked(snapshot.flashcards, async (client, chunk) => {
        for (const f of chunk) {
          await client.query(
            `INSERT INTO flashcards (
               id, topic_id, subskill_id, source_session_id, card_type, front, back,
               status, fsrs_state, due_at, stability, difficulty, elapsed_days,
               scheduled_days, reps, lapses, consecutive_correct, last_review_at,
               created_at, updated_at
             ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20)`,
            [
              f.id,
              f.topicId,
              f.subskillId,
              f.sourceSessionId,
              f.cardType,
              f.front,
              f.back,
              f.status,
              f.fsrsState,
              f.dueAt,
              f.stability,
              f.difficulty,
              f.elapsedDays,
              f.scheduledDays,
              f.reps,
              f.lapses,
              f.consecutiveCorrect,
              f.lastReviewAt,
              f.createdAt,
              f.updatedAt,
            ]
          );
        }
      });

      await insertChunked(snapshot.cardReviews, async (client, chunk) => {
        for (const r of chunk) {
          await client.query(
            `INSERT INTO card_reviews (
               id, flashcard_id, rating, elapsed_ms, state_before, state_after,
               stability_after, difficulty_after, reviewed_at
             ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
            [
              r.id,
              r.flashcardId,
              r.rating,
              r.elapsedMs,
              r.stateBefore,
              r.stateAfter,
              r.stabilityAfter,
              r.difficultyAfter,
              r.reviewedAt,
            ]
          );
        }
      });

      const articleTitlesById = new Map<string, string>();
      await insertChunked(snapshot.kbArticles, async (client, chunk) => {
        for (const a of chunk) {
          articleTitlesById.set(a.id, a.title);
          await client.query(
            `INSERT INTO kb_articles (id, topic_id, slug, title, overview_markdown, updated_at)
             VALUES ($1, $2, $3, $4, $5, $6)`,
            [a.id, a.topicId, a.slug, a.title, a.overviewMarkdown, a.updatedAt]
          );
        }
      });

      for (const a of snapshot.kbArticles) {
        const overviewTokens = indexDocumentTokens({
          articleTitle: a.title,
          overview: a.overviewMarkdown,
        });
        await runTx(async (client) => {
          await replaceDocSearchTokens(client, {
            docId: `overview:${a.id}`,
            docKind: "overview",
            articleId: a.id,
            sectionId: null,
            tokens: overviewTokens,
          });
        });
      }

      await insertChunked(snapshot.kbSections, async (client, chunk) => {
        for (const s of chunk) {
          await client.query(
            `INSERT INTO kb_sections (
               id, article_id, subskill_id, sort_order, title, body_markdown,
               pitfalls_markdown, source_session_ids_json, source_card_ids_json,
               user_edited, last_synthesized_at, updated_at
             ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
            [
              s.id,
              s.articleId,
              s.subskillId,
              s.sortOrder,
              s.title,
              s.bodyMarkdown,
              s.pitfallsMarkdown,
              s.sourceSessionIdsJson,
              s.sourceCardIdsJson,
              s.userEdited ? 1 : 0,
              s.lastSynthesizedAt,
              s.updatedAt,
            ]
          );
        }
      });

      for (const s of snapshot.kbSections) {
        const tokens = indexDocumentTokens({
          articleTitle: articleTitlesById.get(s.articleId) ?? "",
          sectionTitle: s.title,
          body: s.bodyMarkdown,
          pitfalls: s.pitfallsMarkdown,
        });
        await runTx(async (client) => {
          await replaceDocSearchTokens(client, {
            docId: `section:${s.id}`,
            docKind: "section",
            articleId: s.articleId,
            sectionId: s.id,
            tokens,
          });
        });
      }

      await insertChunked(snapshot.kbRevisions, async (client, chunk) => {
        for (const r of chunk) {
          await client.query(
            `INSERT INTO kb_revisions (
               id, section_id, trigger_type, change_summary, snapshot_title,
               snapshot_body_markdown, snapshot_pitfalls_markdown, created_at
             ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
            [
              r.id,
              r.sectionId,
              r.triggerType,
              r.changeSummary,
              r.snapshotTitle,
              r.snapshotBodyMarkdown,
              r.snapshotPitfallsMarkdown,
              r.createdAt,
            ]
          );
        }
      });

      await insertChunked(safeSettings, async (client, chunk) => {
        for (const setting of chunk) {
          await client.query(
            `INSERT INTO app_settings (key, value_json, updated_at)
             VALUES ($1, $2, $3)`,
            [setting.key, setting.valueJson, setting.updatedAt]
          );
        }
      });
    },
  };
}
