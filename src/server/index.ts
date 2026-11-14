import fs from "node:fs";
import path from "node:path";
import { createAppServer } from "./app.js";
import { openDatabase } from "./db/connection.js";

const envPath = path.resolve(process.cwd(), ".env");
if (fs.existsSync(envPath)) {
  process.loadEnvFile(envPath);
}

const port = Number(process.env.PORT) || 3001;
const isProduction = process.env.NODE_ENV === "production";
const staticDir = isProduction ? path.resolve(process.cwd(), "dist") : undefined;

const db = openDatabase();
const server = createAppServer({ db, staticDir });

server.listen(port, "127.0.0.1", () => {
  console.log(`Skilling server listening on http://127.0.0.1:${port}`);
});

function shutdown(signal: string) {
  console.log(`Received ${signal}, shutting down...`);
  server.close(() => {
    db.close();
    process.exit(0);
  });
}

process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));
