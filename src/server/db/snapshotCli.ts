import fs from "node:fs";
import path from "node:path";
import { createDataStore } from "./dataStore.js";
import { parseSnapshotBuffer, serializeSnapshotGz } from "./snapshot.js";

async function main(): Promise<void> {
  const [, , mode, fileArg] = process.argv;
  if (mode !== "export" && mode !== "import") {
    throw new Error("Usage: snapshotCli.ts <export|import> [file-path]");
  }

  const store = await createDataStore(process.env);
  try {
    if (mode === "export") {
      const snapshot = await store.exportSnapshot();
      const targetPath = path.resolve(
        process.cwd(),
        fileArg ??
          `data/skilling-snapshot-${new Date().toISOString().slice(0, 10)}.json.gz`
      );
      fs.mkdirSync(path.dirname(targetPath), { recursive: true });
      if (targetPath.endsWith(".json")) {
        fs.writeFileSync(targetPath, JSON.stringify(snapshot, null, 2), "utf8");
      } else {
        fs.writeFileSync(targetPath, serializeSnapshotGz(snapshot));
      }
      console.log(
        JSON.stringify({
          ok: true,
          mode: "export",
          driver: store.driver,
          path: targetPath,
          topics: snapshot.topics.length,
        })
      );
      return;
    }

    if (!fileArg) {
      throw new Error("Input snapshot path is required for import.");
    }
    const sourcePath = path.resolve(process.cwd(), fileArg);
    const raw = fs.readFileSync(sourcePath);
    const snapshot = parseSnapshotBuffer(raw);
    await store.importSnapshot(snapshot);
    console.log(
      JSON.stringify({
        ok: true,
        mode: "import",
        driver: store.driver,
        path: sourcePath,
        topics: snapshot.topics.length,
      })
    );
  } finally {
    await store.close();
  }
}

const isEntrypoint =
  process.argv[1] !== undefined &&
  import.meta.url.endsWith(process.argv[1].replace(/\\/g, "/"));

if (isEntrypoint) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
