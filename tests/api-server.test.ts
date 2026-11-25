import type { AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";
import { createAppServer } from "../src/server/app.js";
import { openDatabase } from "../src/server/db/connection.js";
import { createLLMService } from "../src/server/llm/llmService.js";
import type { LLMService } from "../src/server/llm/types.js";
import { resolveRuntimeLLMConfig } from "../src/server/settings/settingsRepo.js";

async function withTestServer(
  run: (baseUrl: string) => Promise<void>,
  llmServiceOverride?: LLMService
) {
  const db = openDatabase(":memory:");
  const env: NodeJS.ProcessEnv = {};
  const llmService =
    llmServiceOverride ??
    createLLMService(() => resolveRuntimeLLMConfig(db, env));

  const server = createAppServer({ db, env, llmService });
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    await run(baseUrl);
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
    });
    db.close();
  }
}

describe("Phase 1 HTTP API", () => {
  it("serves health, overview, topics CRUD, and masked settings", async () => {
    await withTestServer(async (baseUrl) => {
      const healthRes = await fetch(`${baseUrl}/api/health`);
      expect(healthRes.status).toBe(200);
      const health = (await healthRes.json()) as { ok: boolean; db: string };
      expect(health.ok).toBe(true);
      expect(health.db).toBe("ok");

      const createRes = await fetch(`${baseUrl}/api/topics`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ title: "Distributed Consensus", targetLevel: 5 }),
      });
      expect(createRes.status).toBe(201);
      const created = (await createRes.json()) as {
        topic: { title: string; slug: string; targetLevel: number };
      };
      expect(created.topic.title).toBe("Distributed Consensus");
      expect(created.topic.slug).toBe("distributed-consensus");
      expect(created.topic.targetLevel).toBe(5);

      const overviewRes = await fetch(`${baseUrl}/api/overview`);
      expect(overviewRes.status).toBe(200);
      const overview = (await overviewRes.json()) as {
        topicsCount: number;
        recentTopics: Array<{ title: string }>;
      };
      expect(overview.topicsCount).toBe(1);
      expect(overview.recentTopics[0]?.title).toBe("Distributed Consensus");

      const putSettingsRes = await fetch(`${baseUrl}/api/settings`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          llmProvider: "anthropic",
          llmModel: "claude-sonnet-4-5",
          retentionPreset: "strict",
          apiKeys: { anthropic: "sk-ant-test-key-4321" },
        }),
      });
      expect(putSettingsRes.status).toBe(200);
      const settingsPayload = (await putSettingsRes.json()) as {
        llmProvider: string;
        retentionPreset: string;
        keys: { anthropic: { configured: boolean; hint: string | null } };
      };
      expect(settingsPayload.llmProvider).toBe("anthropic");
      expect(settingsPayload.retentionPreset).toBe("strict");
      expect(settingsPayload.keys.anthropic).toEqual({
        configured: true,
        source: "db",
        hint: "...4321",
      });

      const badJsonRes = await fetch(`${baseUrl}/api/topics`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{bad",
      });
      expect(badJsonRes.status).toBe(400);

      const missingRouteRes = await fetch(`${baseUrl}/api/nonexistent`);
      expect(missingRouteRes.status).toBe(404);
    });
  });

  it("handles test-llm both for missing credentials and mocked provider success", async () => {
    await withTestServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/api/settings/test-llm`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ provider: "gemini", model: "gemini-2.5-pro" }),
      });
      expect(res.status).toBe(200);
      const data = (await res.json()) as { ok: boolean; message: string };
      expect(data.ok).toBe(false);
      expect(data.message).toContain("Missing API key");
    });

    const mockService: LLMService = {
      async *streamSocraticTurn() {
        yield { type: "done", fullText: "" };
      },
      async extractFlashcardsFromSession() {
        return [];
      },
      async planKbEntries() {
        return { suggestions: [] };
      },
      async generateKbEntry(input) {
        return {
          title: input.requestedTitle,
          shortDescription: "Short test description.",
          appliesTo: ["PostgreSQL"],
          confidence: 0.9,
          body: {
            oneSentence: "Test concept.",
            mentalModel: "Mental model.",
            howItWorksMarkdown: "Details.",
            flowSteps: [],
            misconceptions: [],
            whyItMatters: "Matters.",
            callouts: [],
            checkYourself: [],
          },
          relatedLinks: [],
        };
      },
      async testConnection(config) {
        return {
          ok: true,
          provider: config.provider,
          model: config.model,
          latencyMs: 12,
          message: `Mock connected to ${config.model}`,
        };
      },
    };

    await withTestServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/api/settings/test-llm`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          provider: "openai_compatible",
          model: "llama3.2",
          baseUrl: "http://localhost:11434/v1",
        }),
      });
      expect(res.status).toBe(200);
      const data = (await res.json()) as { ok: boolean; message: string };
      expect(data.ok).toBe(true);
      expect(data.message).toContain("llama3.2");
    }, mockService);
  });

  it("DELETE /api/topics/:id preserves topic KB entries by default and deletes them with ?deleteKbEntries=true", async () => {
    const db = openDatabase(":memory:");
    const store = (await import("../src/server/db/sqliteDataStore.js")).createSqliteDataStore(
      db
    );
    const server = (await import("../src/server/app.js")).createAppServer({
      db,
      env: {},
      llmService: createLLMService(() => resolveRuntimeLLMConfig(db, {})),
    });
    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", () => resolve());
    });
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    try {
      const topicA = await store.createTopic({
        title: "Keep KB Topic",
        targetLevel: 4,
      });
      const topicB = await store.createTopic({
        title: "Delete KB Topic",
        targetLevel: 4,
      });
      const [subA] = await store.upsertSubskills(topicA.id, [
        { sortOrder: 1, title: "Sub A", level: 2 },
      ]);
      const [subB] = await store.upsertSubskills(topicB.id, [
        { sortOrder: 1, title: "Sub B", level: 2 },
      ]);
      if (!subA || !subB) throw new Error("Expected subskills");

      const sessionA = await store.createSession(topicA.id, subA.id);
      await store.appendMessage({
        sessionId: sessionA.id,
        role: "user",
        content: "Question in session A",
      });
      await store.createFlashcards([
        {
          topicId: topicA.id,
          subskillId: subA.id,
          sourceSessionId: sessionA.id,
          cardType: "concept",
          front: "Front A",
          back: "Back A",
          status: "active",
        },
      ]);

      const kbA = await store.upsertKbEntry({
        topicId: topicA.id,
        entryType: "concept",
        subtype: null,
        title: "Preserved Concept",
        shortDescription: "Should survive topic deletion.",
        appliesToJson: "[]",
        bodyJson: JSON.stringify({
          oneSentence: "S.",
          mentalModel: "M.",
          howItWorksMarkdown: "H.",
          flowSteps: [],
          misconceptions: [],
          whyItMatters: "W.",
          callouts: [],
          checkYourself: [],
        }),
        searchText: "Preserved Concept",
        subskillLinks: [{ subskillId: subA.id, topicId: topicA.id, sortOrder: 1 }],
      });

      const kbB = await store.upsertKbEntry({
        topicId: topicB.id,
        entryType: "concept",
        subtype: null,
        title: "Removed Concept",
        shortDescription: "Should be removed on opt-in.",
        appliesToJson: "[]",
        bodyJson: JSON.stringify({
          oneSentence: "S.",
          mentalModel: "M.",
          howItWorksMarkdown: "H.",
          flowSteps: [],
          misconceptions: [],
          whyItMatters: "W.",
          callouts: [],
          checkYourself: [],
        }),
        searchText: "Removed Concept",
        subskillLinks: [{ subskillId: subB.id, topicId: topicB.id, sortOrder: 1 }],
      });

      const sharedRef = await store.upsertKbEntry({
        topicId: null,
        entryType: "reference",
        subtype: "command",
        title: "Shared Command",
        shortDescription: "Shared ref.",
        appliesToJson: "[]",
        bodyJson: JSON.stringify({
          name: "shared-cmd",
          manualSection: "1",
          summaryLine: "shared",
          synopsis: "shared-cmd",
          description: "Shared command reference.",
          options: [],
          lookupRows: [],
          examples: [],
          outputFields: [],
          exitStatus: [],
          files: [],
          gotchas: [],
        }),
        searchText: "Shared Command",
        subskillLinks: [
          { subskillId: subA.id, topicId: topicA.id, sortOrder: 1 },
          { subskillId: subB.id, topicId: topicB.id, sortOrder: 1 },
        ],
      });

      const delARes = await fetch(`${baseUrl}/api/topics/${topicA.id}`, {
        method: "DELETE",
      });
      expect(delARes.status).toBe(200);
      expect(await delARes.json()).toEqual({ deleted: true });

      expect(await store.getTopicRecordById(topicA.id)).toBeNull();
      expect(await store.listSessionsByTopic(topicA.id)).toEqual([]);
      expect(await store.listMessagesByTopic(topicA.id)).toEqual([]);
      expect(await store.listFlashcards({ topicId: topicA.id })).toEqual([]);
      const keptKbA = await store.getKbEntryById(kbA.id);
      expect(keptKbA).not.toBeNull();
      expect(keptKbA?.topicId).toBeNull();

      const delBRes = await fetch(
        `${baseUrl}/api/topics/${topicB.id}?deleteKbEntries=true`,
        { method: "DELETE" }
      );
      expect(delBRes.status).toBe(200);
      expect(await delBRes.json()).toEqual({ deleted: true });

      expect(await store.getTopicRecordById(topicB.id)).toBeNull();
      expect(await store.getKbEntryById(kbB.id)).toBeNull();
      expect(await store.getKbEntryById(sharedRef.id)).not.toBeNull();
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
      db.close();
    }
  });
});
