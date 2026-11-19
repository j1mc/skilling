import { createDsqlDataStore } from "./dsqlDataStore.js";
import { createDsqlPool } from "./dsqlPool.js";
import { openSqliteDataStore } from "./sqliteDataStore.js";
import type { DataStore, SkillingDbDriver } from "./types.js";

export function resolveDbDriver(
  env: NodeJS.ProcessEnv = process.env
): SkillingDbDriver {
  return env.SKILLING_DB_DRIVER?.trim().toLowerCase() === "dsql"
    ? "dsql"
    : "sqlite";
}

export async function createDataStore(
  env: NodeJS.ProcessEnv = process.env,
  explicitSqlitePath?: string
): Promise<DataStore> {
  const driver = resolveDbDriver(env);
  if (driver === "dsql") {
    const pool = createDsqlPool({}, env);
    return createDsqlDataStore({ pool, ownsPool: true });
  }
  return openSqliteDataStore(explicitSqlitePath);
}
