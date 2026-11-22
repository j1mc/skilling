import { describe, expect, it } from "vitest";
import {
  DSQL_MIGRATIONS,
  ensureAppRuntimeRoles,
  runDsqlMigrations,
  type DsqlMigrationClient,
} from "../src/server/db/dsqlMigrations.js";

describe("DSQL migrations & DDL linting", () => {
  it("enforces all Aurora DSQL DDL constraints across every migration", () => {
    expect(DSQL_MIGRATIONS.length).toBeGreaterThanOrEqual(47);

    for (const migration of DSQL_MIGRATIONS) {
      const sql = migration.sql.trim();
      expect(sql).not.toMatch(/;/);
      expect(sql).not.toMatch(/\b(?:BEGIN|COMMIT|ROLLBACK)\b/i);
      expect(sql).not.toMatch(/\bREFERENCES\b/i);
      expect(sql).not.toMatch(/\bFOREIGN\s+KEY\b/i);
      expect(sql).not.toMatch(/\bAUTOINCREMENT\b/i);
      expect(sql).not.toMatch(/\bFTS5\b/i);
      expect(sql).not.toMatch(/\bVIRTUAL\s+TABLE\b/i);
      expect(sql).not.toMatch(/\bCREATE\s+TRIGGER\b/i);
      expect(sql).not.toMatch(/\bREAL\b/i);
      expect(sql).not.toMatch(/\bctid\b/i);

      if (/^CREATE\s+INDEX\b/i.test(sql)) {
        expect(migration.isAsyncIndex).toBe(true);
        expect(sql).toMatch(/^CREATE\s+INDEX\s+ASYNC\s+IF\s+NOT\s+EXISTS\b/i);
        expect(sql).not.toMatch(/\b(?:ASC|DESC)\b/i);
      }
    }

    const allSql = DSQL_MIGRATIONS.map((m) => m.sql).join("\n");
    expect(allSql).toContain("DOUBLE PRECISION");
    expect(allSql).toContain("CHECK (key NOT LIKE 'api_key_%')");
    expect(allSql).toContain("CREATE TABLE IF NOT EXISTS kb_entries");
    expect(allSql).toContain("CREATE TABLE IF NOT EXISTS kb_search_tokens");
    expect(allSql).toContain("PRIMARY KEY (token, entry_id)");
    expect(allSql).toContain("INCLUDE (level, kb_status)");
    expect(allSql).toContain("INCLUDE (fsrs_state, stability, consecutive_correct)");
    expect(allSql).toContain("idx_misconceptions_topic");
    expect(allSql).toContain("idx_misconceptions_session");
    expect(allSql).toContain("idx_flashcards_topic_status_due");
    expect(allSql).toContain("idx_flashcards_source_session");
    expect(allSql).toContain("idx_kb_entries_topic_type");
    expect(allSql).toContain("idx_kb_entry_subskills_subskill");
    expect(allSql).toContain("idx_kb_suggestions_topic_status");
  });

  it("executes migrations outside transactions, waits for async index jobs, and validates pg_index", async () => {
    const queries: Array<{ text: string; values?: unknown[] }> = [];
    const client: DsqlMigrationClient = {
      async query(text, values) {
        queries.push({ text, values });
        if (text.includes("SELECT name FROM schema_migrations")) {
          return {
            rows: [{ name: "001_create_topics" }],
          } as never;
        }
        if (text.includes("CREATE INDEX ASYNC")) {
          return {
            rows: [{ job_id: "job-123" }],
          } as never;
        }
        if (text.includes("pg_index")) {
          return { rows: [] } as never;
        }
        return { rows: [] } as never;
      },
    };

    const applied = await runDsqlMigrations(client, { pollIntervalMs: 1 });
    expect(applied).not.toContain("001_create_topics");
    expect(applied).toContain("002_create_subskills");
    expect(applied).toContain("003_idx_subskills_topic_order");

    expect(
      queries.some((q) => /\b(?:BEGIN|COMMIT)\b/i.test(q.text))
    ).toBe(false);
    expect(
      queries.some((q) => q.text === "CALL sys.wait_for_job($1)" && q.values?.[0] === "job-123")
    ).toBe(true);
    expect(
      queries.some((q) => q.text.includes("i.indisvalid = false"))
    ).toBe(true);
  });

  it("falls back to polling sys.jobs when wait_for_job is absent and aborts on invalid index", async () => {
    let pollCalls = 0;
    const fallbackClient: DsqlMigrationClient = {
      async query(text) {
        if (text.includes("SELECT name FROM schema_migrations")) {
          return { rows: [] } as never;
        }
        if (text.includes("CREATE INDEX ASYNC")) {
          return { rows: [{ job_id: "job-poll" }] } as never;
        }
        if (text.startsWith("CALL sys.wait_for_job")) {
          const err = new Error("function sys.wait_for_job does not exist");
          (err as { code?: string }).code = "42883";
          throw err;
        }
        if (text.includes("FROM sys.jobs")) {
          pollCalls += 1;
          return {
            rows: [{ status: pollCalls >= 2 ? "completed" : "running" }],
          } as never;
        }
        if (text.includes("pg_index")) {
          return { rows: [] } as never;
        }
        return { rows: [] } as never;
      },
    };

    const applied = await runDsqlMigrations(fallbackClient, { pollIntervalMs: 1 });
    expect(applied.length).toBe(DSQL_MIGRATIONS.length);
    expect(pollCalls).toBeGreaterThanOrEqual(2);

    const invalidIndexClient: DsqlMigrationClient = {
      async query(text) {
        if (text.includes("SELECT name FROM schema_migrations")) {
          return { rows: [] } as never;
        }
        if (text.includes("pg_index")) {
          return { rows: [{ index_name: "idx_subskills_topic_order" }] } as never;
        }
        return { rows: [] } as never;
      },
    };

    await expect(
      runDsqlMigrations(invalidIndexClient, { pollIntervalMs: 1 })
    ).rejects.toThrow(/Invalid DSQL index detected/);
  });

  it("idempotently bootstraps skilling_app and skilling_backup roles and IAM mappings", async () => {
    const executed: string[] = [];
    const client: DsqlMigrationClient = {
      async query(text) {
        executed.push(text.trim());
        if (text.includes("FROM pg_roles")) {
          return { rows: [{ rolname: "skilling_app" }] } as never;
        }
        if (text.startsWith("CREATE ROLE")) {
          const err = new Error("duplicate_object");
          (err as { code?: string }).code = "42710";
          throw err;
        }
        if (text.includes("FROM sys.iam_pg_role_mappings")) {
          return {
            rows: [
              {
                pg_role_name: "skilling_app",
                arn: "arn:aws:iam::123456789012:role/SkillingApiLambdaRole",
              },
            ],
          } as never;
        }
        return { rows: [] } as never;
      },
    };

    await ensureAppRuntimeRoles(client, {
      apiRoleArn: "arn:aws:iam::123456789012:role/SkillingApiLambdaRole",
      backupRoleArn: "arn:aws:iam::123456789012:role/SkillingBackupLambdaRole",
    });

    expect(executed).toContain(
      "GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE topics, subskills, sessions, messages, misconceptions, flashcards, card_reviews, kb_entries, kb_entry_subskills, kb_entry_links, kb_entry_revisions, kb_suggestions, kb_search_tokens, app_settings TO skilling_app"
    );
    expect(executed).toContain(
      "GRANT SELECT ON TABLE topics, subskills, sessions, messages, misconceptions, flashcards, card_reviews, kb_entries, kb_entry_subskills, kb_entry_links, kb_entry_revisions, kb_suggestions, kb_search_tokens, app_settings, schema_migrations TO skilling_backup"
    );
    expect(
      executed.some((s) =>
        s.includes("AWS IAM GRANT skilling_app TO 'arn:aws:iam::123456789012:role/SkillingApiLambdaRole'")
      )
    ).toBe(false);
    expect(executed).toContain(
      "AWS IAM GRANT skilling_backup TO 'arn:aws:iam::123456789012:role/SkillingBackupLambdaRole'"
    );

    await expect(
      ensureAppRuntimeRoles(client, {
        apiRoleArn: "arn:invalid'; DROP TABLE topics;--",
      })
    ).rejects.toThrow(/Invalid IAM Role ARN/);
  });
});
