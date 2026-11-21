import { describe, expect, it } from "vitest";
import { openDatabase } from "../src/server/db/connection.js";
import {
  getPublicSettings,
  isProviderConfigured,
  resolveRuntimeLLMConfig,
  updateSettings,
} from "../src/server/settings/settingsRepo.js";

describe("SQLite migrations & FTS5 triggers", () => {
  it("creates all required schema tables and keeps kb_search_fts synchronized", () => {
    const db = openDatabase(":memory:");
    try {
      const tables = db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type IN ('table', 'view') ORDER BY name"
        )
        .all() as Array<{ name: string }>;
      const tableNames = new Set(tables.map((t) => t.name));

      for (const required of [
        "topics",
        "subskills",
        "sessions",
        "messages",
        "misconceptions",
        "flashcards",
        "card_reviews",
        "kb_articles",
        "kb_sections",
        "kb_revisions",
        "kb_search_fts",
        "app_settings",
        "schema_migrations",
      ]) {
        expect(tableNames.has(required)).toBe(true);
      }

      const now = new Date().toISOString();
      db.prepare(
        "INSERT INTO topics (id, slug, title, created_at, updated_at) VALUES ('t1', 'postgres-indexes', 'PostgreSQL Indexes', ?, ?)"
      ).run(now, now);
      db.prepare(
        "INSERT INTO kb_articles (id, topic_id, slug, title, overview_markdown, updated_at) VALUES ('a1', 't1', 'postgres-indexes', 'PostgreSQL Indexes', 'Overview', ?)"
      ).run(now);
      db.prepare(
        "INSERT INTO kb_sections (id, article_id, sort_order, title, body_markdown, pitfalls_markdown, updated_at) VALUES ('s1', 'a1', 1, 'B-Tree Basics', 'Balanced tree lookup in logarithmic time', 'Watch out for leading wildcards', ?)"
      ).run(now);

      const initialMatch = db
        .prepare(
          "SELECT section_id, article_slug FROM kb_search_fts WHERE kb_search_fts MATCH 'logarithmic'"
        )
        .all() as Array<{ section_id: string; article_slug: string }>;
      expect(initialMatch).toEqual([
        { section_id: "s1", article_slug: "postgres-indexes" },
      ]);

      db.prepare(
        "UPDATE kb_sections SET body_markdown = 'Hash and B-Tree comparisons' WHERE id = 's1'"
      ).run();

      expect(
        db
          .prepare("SELECT section_id FROM kb_search_fts WHERE kb_search_fts MATCH 'logarithmic'")
          .all()
      ).toEqual([]);
      expect(
        db
          .prepare("SELECT section_id FROM kb_search_fts WHERE kb_search_fts MATCH 'Hash'")
          .all()
      ).toEqual([{ section_id: "s1" }]);

      db.prepare("DELETE FROM kb_sections WHERE id = 's1'").run();
      expect(
        db
          .prepare("SELECT section_id FROM kb_search_fts WHERE kb_search_fts MATCH 'Hash'")
          .all()
      ).toEqual([]);
    } finally {
      db.close();
    }
  });
});

describe("Settings precedence & secret masking", () => {
  it("resolves DB over env, masks keys, preserves existing keys on partial update, and detects localhost Ollama", () => {
    const db = openDatabase(":memory:");
    try {
      const env: NodeJS.ProcessEnv = {
        LLM_PROVIDER: "anthropic",
        ANTHROPIC_API_KEY: "sk-ant-env-secret-9876",
        GEMINI_API_KEY: "AIzaSyEnvSecretKey1234",
      };

      const initial = getPublicSettings(db, env);
      expect(initial.llmProvider).toBe("anthropic");
      expect(initial.keys.anthropic).toEqual({
        configured: true,
        source: "env",
        hint: "...9876",
      });
      expect(JSON.stringify(initial)).not.toContain("sk-ant-env-secret-9876");
      expect(JSON.stringify(initial)).not.toContain("AIzaSyEnvSecretKey1234");

      const updated = updateSettings(
        db,
        {
          llmProvider: "gemini",
          retentionPreset: "rapid",
          apiKeys: {
            gemini: "AIzaSyDbOverrideKey5555",
          },
        },
        env
      );

      expect(updated.llmProvider).toBe("gemini");
      expect(updated.retentionPreset).toBe("rapid");
      expect(updated.keys.gemini).toEqual({
        configured: true,
        source: "db",
        hint: "...5555",
      });
      expect(updated.keys.anthropic).toEqual({
        configured: true,
        source: "env",
        hint: "...9876",
      });

      const afterNonKeyUpdate = updateSettings(db, { colorMode: "dark" }, env);
      expect(afterNonKeyUpdate.colorMode).toBe("dark");
      expect(afterNonKeyUpdate.keys.gemini.hint).toBe("...5555");

      const cleared = updateSettings(db, { apiKeys: { gemini: null } }, env);
      expect(cleared.keys.gemini).toEqual({
        configured: true,
        source: "env",
        hint: "...1234",
      });

      const ollamaConfig = resolveRuntimeLLMConfig(db, {}, {
        provider: "openai_compatible",
        model: "llama3.2",
        baseUrl: "http://localhost:11434/v1",
      });
      expect(isProviderConfigured(ollamaConfig)).toBe(true);

      const remoteOpenAIConfig = resolveRuntimeLLMConfig(db, {}, {
        provider: "openai_compatible",
        model: "gpt-4.1",
        baseUrl: "https://api.openai.com/v1",
      });
      expect(isProviderConfigured(remoteOpenAIConfig)).toBe(false);
    } finally {
      db.close();
    }
  });

  it("supports top-level openrouter provider, key masking, env fallback, and auto-wired base URL", () => {
    const db = openDatabase(":memory:");
    try {
      const env: NodeJS.ProcessEnv = {
        LLM_PROVIDER: "openrouter",
        OPENROUTER_API_KEY: "sk-or-v1-env-secret-4321",
      };

      const initial = getPublicSettings(db, env);
      expect(initial.llmProvider).toBe("openrouter");
      expect(initial.llmModel).toBe("anthropic/claude-sonnet-4.6");
      expect(initial.keys.openrouter).toEqual({
        configured: true,
        source: "env",
        hint: "...4321",
      });
      expect(JSON.stringify(initial)).not.toContain("sk-or-v1-env-secret-4321");

      const updated = updateSettings(
        db,
        {
          apiKeys: {
            openrouter: "sk-or-v1-db-secret-9999",
          },
        },
        env
      );
      expect(updated.keys.openrouter).toEqual({
        configured: true,
        source: "db",
        hint: "...9999",
      });

      const runtime = resolveRuntimeLLMConfig(db, env, {
        provider: "openrouter",
        model: "google/gemini-2.5-pro",
      });
      expect(runtime.baseUrl).toBe("https://openrouter.ai/api/v1");
      expect(runtime.apiKey).toBe("sk-or-v1-db-secret-9999");
      expect(isProviderConfigured(runtime)).toBe(true);

      const cleared = updateSettings(db, { apiKeys: { openrouter: null } }, env);
      expect(cleared.keys.openrouter).toEqual({
        configured: true,
        source: "env",
        hint: "...4321",
      });
    } finally {
      db.close();
    }
  });
});
