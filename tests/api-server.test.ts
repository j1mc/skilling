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
});
