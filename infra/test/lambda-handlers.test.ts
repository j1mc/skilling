import { afterEach, describe, expect, it } from "vitest";
import { parseSnapshotBuffer } from "../../src/server/db/snapshot.js";
import { openSqliteDataStore } from "../../src/server/db/sqliteDataStore.js";
import {
  runBackupExport,
  setBackupS3ClientForTests,
  setBackupStoreFactoryForTests,
} from "../lambda/backupExport.js";
import {
  setCircuitBreakerSsmClientForTests,
  tripSpendCircuitBreaker,
} from "../lambda/circuitBreaker.js";

describe("Auxiliary Lambda handlers", () => {
  afterEach(() => {
    setCircuitBreakerSsmClientForTests(null);
    setBackupS3ClientForTests(null);
    setBackupStoreFactoryForTests(null);
  });

  it("trips /skilling/prod/runtime/circuit-open in SSM", async () => {
    const sentCommands: Array<{ input: Record<string, unknown> }> = [];
    setCircuitBreakerSsmClientForTests({
      async send(cmd) {
        sentCommands.push(cmd as unknown as { input: Record<string, unknown> });
        return {};
      },
    });

    const result = await tripSpendCircuitBreaker({
      SSM_CIRCUIT_BREAKER_PARAM: "/skilling/prod/runtime/circuit-open",
    });

    expect(result).toEqual({
      ok: true,
      parameter: "/skilling/prod/runtime/circuit-open",
      circuitOpen: true,
    });
    expect(sentCommands).toHaveLength(1);
    const firstCmd = sentCommands[0];
    if (!firstCmd) throw new Error("Expected sent SSM command");
    expect(firstCmd.input).toEqual({
      Name: "/skilling/prod/runtime/circuit-open",
      Type: "String",
      Value: "true",
      Overwrite: true,
    });
  });

  it("exports gzipped logical snapshot to backups/skilling-YYYY-MM-DD.json.gz with secrets stripped", async () => {
    const store = await openSqliteDataStore(":memory:");
    await store.createTopic({
      title: "DSQL Internals",
      description: "OCC & storage",
      targetLevel: 4,
    });
    await store.applySettingsUpdates([
      { key: "theme_slug", value: "neutral" },
      { key: "api_key_openai_compatible", value: "sk-must-never-leave" },
    ]);

    let closed = false;
    const origClose = store.close.bind(store);
    store.close = async () => {
      closed = true;
      await origClose();
    };

    const uploaded: Array<{
      Bucket?: string;
      Key?: string;
      Body?: Buffer;
      ContentType?: string;
      ServerSideEncryption?: string;
    }> = [];

    setBackupStoreFactoryForTests(async () => store);
    setBackupS3ClientForTests({
      async send(cmd) {
        uploaded.push(
          (cmd as unknown as { input: (typeof uploaded)[number] }).input
        );
        return {};
      },
    });

    const fixedDate = new Date("2026-11-19T08:00:00.000Z");
    const res = await runBackupExport({
      now: fixedDate,
      env: { BACKUP_BUCKET_NAME: "skilling-backup-test" },
    });

    expect(closed).toBe(true);
    expect(res.ok).toBe(true);
    expect(res.key).toBe("backups/skilling-2026-11-19.json.gz");
    expect(res.topics).toBe(1);
    expect(uploaded).toHaveLength(1);
    const uploadedObj = uploaded[0];
    if (!uploadedObj) throw new Error("Expected uploaded backup object");
    expect(uploadedObj.Bucket).toBe("skilling-backup-test");
    expect(uploadedObj.ContentType).toBe("application/gzip");
    expect(uploadedObj.ServerSideEncryption).toBe("AES256");

    const parsed = parseSnapshotBuffer(uploadedObj.Body!);
    expect(parsed.topics).toHaveLength(1);
    expect(parsed.topics[0]?.slug).toBe("dsql-internals");
    expect(parsed.appSettings.some((s) => s.key === "theme_slug")).toBe(true);
    expect(parsed.appSettings.some((s) => s.key.startsWith("api_key_"))).toBe(
      false
    );
  });
});
