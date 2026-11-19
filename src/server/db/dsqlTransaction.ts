import type { QueryResult, QueryResultRow } from "pg";

export interface DsqlTransactionClient {
  query<R extends QueryResultRow = QueryResultRow>(
    text: string,
    values?: unknown[]
  ): Promise<QueryResult<R>>;
  release(err?: boolean | Error): void;
}

export interface DsqlTransactionPool {
  connect(): Promise<DsqlTransactionClient>;
}

export interface DsqlTransactionOptions {
  maxRetries?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
  onRetry?: (attempt: number, reason: string) => void;
}

const TRANSIENT_SQLSTATES = new Set(["08006", "08003", "08000", "57P01"]);
const TRANSIENT_NODE_CODES = new Set([
  "ECONNRESET",
  "ETIMEDOUT",
  "EPIPE",
  "ECONNREFUSED",
]);

function extractErrorCode(err: unknown): string {
  if (!err || typeof err !== "object") return "";
  const record = err as { code?: unknown };
  return typeof record.code === "string" ? record.code : "";
}

export function isDsqlOccError(err: unknown): boolean {
  const code = extractErrorCode(err);
  if (code === "40001") return true;
  const message = err instanceof Error ? err.message : String(err);
  return /\b(?:40001|OC000|OC001)\b/.test(message);
}

export function isDsqlSocketError(err: unknown): boolean {
  const code = extractErrorCode(err);
  if (TRANSIENT_SQLSTATES.has(code) || TRANSIENT_NODE_CODES.has(code)) {
    return true;
  }
  const message = err instanceof Error ? err.message : String(err);
  return /Connection terminated|socket hang up|ECONNRESET|ETIMEDOUT|EPIPE|08006|08003|57P01/i.test(
    message
  );
}

export function isRetryableDsqlError(err: unknown): boolean {
  return isDsqlOccError(err) || isDsqlSocketError(err);
}

export function computeFullJitterDelayMs(
  attempt: number,
  baseDelayMs: number,
  maxDelayMs: number,
  random: () => number = Math.random
): number {
  const cap = Math.min(maxDelayMs, baseDelayMs * 2 ** attempt);
  return Math.floor(random() * cap);
}

function defaultSleep(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function withDsqlTransaction<T>(
  pool: DsqlTransactionPool,
  fn: (client: DsqlTransactionClient) => Promise<T>,
  options: DsqlTransactionOptions = {}
): Promise<T> {
  const maxRetries = options.maxRetries ?? 5;
  const baseDelayMs = options.baseDelayMs ?? 25;
  const maxDelayMs = options.maxDelayMs ?? 1000;
  const sleep = options.sleep ?? defaultSleep;
  const random = options.random ?? Math.random;

  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    let client: DsqlTransactionClient;
    try {
      client = await pool.connect();
    } catch (connectErr) {
      if (attempt < maxRetries && isRetryableDsqlError(connectErr)) {
        const code = extractErrorCode(connectErr) || "CONNECT_ERR";
        options.onRetry?.(attempt + 1, code);
        await sleep(computeFullJitterDelayMs(attempt, baseDelayMs, maxDelayMs, random));
        continue;
      }
      throw connectErr;
    }

    let evictSocket = false;
    try {
      await client.query("BEGIN");
      const result = await fn(client);
      await client.query("COMMIT");
      return result;
    } catch (err) {
      if (isDsqlSocketError(err)) {
        evictSocket = true;
      } else {
        try {
          await client.query("ROLLBACK");
        } catch {
          evictSocket = true;
        }
      }

      if (attempt < maxRetries && isRetryableDsqlError(err)) {
        const code = extractErrorCode(err) || (isDsqlOccError(err) ? "40001" : "SOCKET");
        options.onRetry?.(attempt + 1, code);
        await sleep(computeFullJitterDelayMs(attempt, baseDelayMs, maxDelayMs, random));
        continue;
      }

      throw err;
    } finally {
      client.release(evictSocket);
    }
  }

  throw new Error("Exhausted Aurora DSQL transaction retries.");
}
