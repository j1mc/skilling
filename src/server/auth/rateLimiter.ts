import { HttpError } from "../httpUtils.js";

export type RateBucketKind = "llm" | "crud";

interface TokenBucketState {
  tokens: number;
  lastRefillMs: number;
}

const BUCKET_CONFIG: Record<
  RateBucketKind,
  { capacity: number; refillPerMs: number }
> = {
  llm: { capacity: 6, refillPerMs: 12 / 60_000 },
  crud: { capacity: 40, refillPerMs: 120 / 60_000 },
};

export interface RateLimiter {
  consume(principalId: string, kind: RateBucketKind): void;
  acquireSseSlot(principalId: string): () => void;
  getActiveStreamCount(principalId: string): number;
  reset(): void;
}

export function createRateLimiter(
  options: { now?: () => number; maxConcurrentStreams?: number } = {}
): RateLimiter {
  const now = options.now ?? (() => Date.now());
  const maxConcurrentStreams = options.maxConcurrentStreams ?? 2;
  const buckets = new Map<string, TokenBucketState>();
  const activeStreams = new Map<string, number>();

  return {
    consume(principalId: string, kind: RateBucketKind): void {
      const cfg = BUCKET_CONFIG[kind];
      const key = `${principalId}:${kind}`;
      const currentMs = now();

      const state = buckets.get(key) ?? {
        tokens: cfg.capacity,
        lastRefillMs: currentMs,
      };

      const elapsed = Math.max(0, currentMs - state.lastRefillMs);
      const refilled = Math.min(
        cfg.capacity,
        state.tokens + elapsed * cfg.refillPerMs
      );

      if (refilled < 1) {
        buckets.set(key, { tokens: refilled, lastRefillMs: currentMs });
        throw new HttpError(
          429,
          "RATE_LIMITED",
          `Rate limit exceeded for ${kind} requests. Please retry shortly.`
        );
      }

      buckets.set(key, {
        tokens: refilled - 1,
        lastRefillMs: currentMs,
      });
    },

    acquireSseSlot(principalId: string): () => void {
      const current = activeStreams.get(principalId) ?? 0;
      if (current >= maxConcurrentStreams) {
        throw new HttpError(
          429,
          "TOO_MANY_STREAMS",
          `Maximum of ${maxConcurrentStreams} concurrent streaming sessions reached.`
        );
      }

      activeStreams.set(principalId, current + 1);
      let released = false;

      return () => {
        if (released) return;
        released = true;
        const count = activeStreams.get(principalId) ?? 0;
        if (count <= 1) {
          activeStreams.delete(principalId);
        } else {
          activeStreams.set(principalId, count - 1);
        }
      };
    },

    getActiveStreamCount(principalId: string): number {
      return activeStreams.get(principalId) ?? 0;
    },

    reset(): void {
      buckets.clear();
      activeStreams.clear();
    },
  };
}
