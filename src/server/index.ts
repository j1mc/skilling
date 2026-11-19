import fs from "node:fs";
import path from "node:path";
import { createAppServer } from "./app.js";
import { createDataStore } from "./db/dataStore.js";
import { isCloudMode } from "./settings/settingsRepo.js";

const envPath = path.resolve(process.cwd(), ".env");
if (fs.existsSync(envPath)) {
  process.loadEnvFile(envPath);
}

async function main(): Promise<void> {
  const host = process.env.HOST?.trim() || "127.0.0.1";
  const port = Number(process.env.PORT) || 3001;
  const isProduction = process.env.NODE_ENV === "production";
  const staticDir =
    isProduction && !isCloudMode(process.env)
      ? path.resolve(process.cwd(), "dist")
      : undefined;

  const store = await createDataStore(process.env);
  const server = createAppServer({ store, staticDir });

  server.listen(port, host, () => {
    console.log(`Skilling server listening on http://${host}:${port}`);
  });

  function shutdown(signal: string) {
    console.log(`Received ${signal}, shutting down...`);
    server.close(() => {
      void store.close().finally(() => process.exit(0));
    });
  }

  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
