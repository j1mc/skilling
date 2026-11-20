import { DsqlSigner } from "@aws-sdk/dsql-signer";
import { Pool, type QueryResult, type QueryResultRow } from "pg";
import type { DsqlTransactionClient } from "./dsqlTransaction.js";

export interface DsqlQueryable {
  query<R extends QueryResultRow = QueryResultRow>(
    text: string,
    values?: unknown[]
  ): Promise<QueryResult<R>>;
}

export interface DsqlPoolLike extends DsqlQueryable {
  connect(): Promise<DsqlTransactionClient>;
  end(): Promise<void>;
}

export interface DsqlPoolOptions {
  endpoint?: string;
  region?: string;
  user?: string;
  max?: number;
}

export function createDsqlPool(
  options: DsqlPoolOptions = {},
  env: NodeJS.ProcessEnv = process.env
): Pool {
  const endpoint = options.endpoint ?? env.DSQL_CLUSTER_ENDPOINT?.trim();
  if (!endpoint) {
    throw new Error("DSQL_CLUSTER_ENDPOINT is required when SKILLING_DB_DRIVER=dsql.");
  }

  const region =
    options.region ??
    env.AWS_REGION?.trim() ??
    env.AWS_DEFAULT_REGION?.trim() ??
    "us-east-1";
  const user = options.user ?? env.DSQL_DB_USER?.trim() ?? "skilling_app";

  const signer = new DsqlSigner({
    hostname: endpoint,
    region,
    expiresIn: 900,
  });

  const pool = new Pool({
    host: endpoint,
    port: 5432,
    database: "postgres",
    user,
    password: () => signer.getDbConnectAuthToken(),
    ssl: { rejectUnauthorized: true },
    max: options.max ?? 4,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 5_000,
    maxLifetimeSeconds: 3_000,
    keepAlive: true,
    allowExitOnIdle: true,
  });

  pool.on("error", (err) => {
    if (!env.VITEST) {
      console.error(
        JSON.stringify({
          level: "error",
          event: "dsql_pool_error",
          message: err instanceof Error ? err.message : String(err),
        })
      );
    }
  });

  return pool;
}
