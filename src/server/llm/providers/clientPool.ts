import { createHash } from "node:crypto";

const MAX_POOLED_CLIENTS = 32;
const clientPool = new Map<string, unknown>();

export function getOrCreatePooledClient<T>(
  keyParts: readonly string[],
  factory: () => T
): T {
  const digest = createHash("sha256")
    .update(JSON.stringify(keyParts))
    .digest("hex");

  if (clientPool.has(digest)) {
    const existing = clientPool.get(digest) as T;
    // Refresh insertion order for LRU eviction
    clientPool.delete(digest);
    clientPool.set(digest, existing);
    return existing;
  }

  if (clientPool.size >= MAX_POOLED_CLIENTS) {
    const oldestKey = clientPool.keys().next().value;
    if (oldestKey !== undefined) {
      clientPool.delete(oldestKey);
    }
  }

  const created = factory();
  clientPool.set(digest, created);
  return created;
}

export function clearClientPoolForTests(): void {
  clientPool.clear();
}
