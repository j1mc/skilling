---
title: Architecture & Operations
description: Runtime storage modes, authentication, rate limiting, health checks, backups, and spend circuit breakers.
---

Skilling shares one HTTP application core (`src/server/app.ts`) across local Node.js execution and AWS Lambda Function URL response streaming (`src/server/lambda.ts`).

## Storage Drivers (`sqlite` vs. `dsql`)

`src/server/db/dataStore.ts` selects the database driver from `SKILLING_DB_DRIVER`:

- **Local `sqlite` mode** (default): Uses `better-sqlite3` (`src/server/db/sqliteDataStore.ts`) with WAL journal mode, foreign keys enabled, FTS5 full-text search triggers (`kb_entries_fts`), and `./data/skilling.db` (or `SKILLING_DB_PATH`).
- **Cloud `dsql` mode** (`SKILLING_DB_DRIVER=dsql`): Connects over IAM-authenticated PostgreSQL (`src/server/db/dsqlPool.ts` + `src/server/db/dsqlDataStore.ts`) using clustered B-tree token search (`kb_search_tokens`) and automatic optimistic concurrency retries (`dsqlOccRetries`). The API Lambda connects as `skilling_app` (CRUD); the backup Lambda connects as `skilling_backup` (`SELECT`-only).

## Authentication & Edge Verification

`src/server/auth/jwtVerifier.ts` enforces two request security layers:

1. **Origin Verification (`x-origin-verify`)**: When `ORIGIN_VERIFY_SECRET` is configured, every `/api/*` request (including `/api/health`) must carry a matching `x-origin-verify` header checked with `timingSafeEqual`, returning `403 FORBIDDEN` otherwise.
2. **Authentication Mode (`SKILLING_AUTH_MODE`)**:
   - Local default (`SKILLING_AUTH_MODE` unset or `"none"`): Permits requests as `local-user`.
   - Cloud mode (`SKILLING_AUTH_MODE=cognito`): Verifies Cognito JWT access tokens (`x-skilling-authorization` or `Authorization: Bearer ...`) against `COGNITO_USER_POOL_ID` and `COGNITO_CLIENT_ID`, and optionally pins `ALLOWED_COGNITO_SUB`.

Common `403 FORBIDDEN` responses from `jwtVerifier.ts`:

- **`Invalid origin verification header.`** — `ORIGIN_VERIFY_SECRET` is set on the API Lambda, and the request either bypassed CloudFront or carried a mismatched `x-origin-verify` header.
- **`Authenticated principal is not permitted.`** — The Cognito JWT verified cleanly, but its `sub` UUID does not match `ALLOWED_COGNITO_SUB` (check the user's `sub` in `SkillingUserPool` against the `ALLOWED_COGNITO_SUB` GitHub Actions repository variable).

## Rate Limiting & Streaming Concurrency

`src/server/auth/rateLimiter.ts` enforces per-principal limits:

- **`llm` bucket**: Burst capacity `6`, refills at `12` requests/minute (`POST /api/settings/test-llm`, `/api/learn/intake`, `/api/sessions/:id/messages`, `/api/sessions/:id/close`, `/api/kb/plan`, `/api/kb/generate`).
- **`crud` bucket**: Burst capacity `40`, refills at `120` requests/minute on standard API routes.
- **SSE streaming cap**: Maximum `2` concurrent streaming responses per principal (`429 TOO_MANY_STREAMS`).

## Health Endpoints

`src/server/app.ts` exposes three health check paths:

| Endpoint | Auth Required | Behavior |
| :--- | :--- | :--- |
| `GET /api/health` | `x-origin-verify` only (when configured) | Shallow liveness check returning `{ ok: true, db: "ok", timestamp }` |
| `GET /api/health?deep=1` | Full auth + `crud` rate limit | Calls `store.ping()` to verify SQLite or Aurora DSQL connectivity |
| `GET /api/health/ready` | Full auth + `crud` rate limit | Deep readiness probe calling `store.ping()` (`{ ok: true, db: "ok", deep: true }`) |

## Backups & Disaster Recovery

- **Local**: Run `npm run db:export` and `npm run db:import-snapshot` (`src/server/db/snapshotCli.ts`) as covered in [Local Deployment](/skilling/deployment/local/).
- **AWS Cloud**: EventBridge Scheduler job `skilling-nightly-backup` triggers `SkillingBackupExportFn` (`infra/lambda/backupExport.ts`) daily at `08:00 UTC` (15-minute flexible window). It exports a gzip-compressed logical snapshot using the read-only `skilling_backup` role into `SkillingBackupBucket` at `backups/skilling-YYYY-MM-DD.json.gz` with a 90-day lifecycle expiration.

## Spend Circuit Breaker & Cost Alarms

`infra/lib/appStack.ts` provisions two independent spend safeguards:

1. **5-Minute CloudWatch Spend Circuit Breaker**: Alarms `SkillingBedrock-TokenSpike` (> `50,000` Bedrock output tokens in 5 minutes) and `SkillingApi-InvokeSpike` (> `300` API invocations in 5 minutes) invoke `SkillingCircuitBreakerFn` (`infra/lambda/circuitBreaker.ts`), which sets SSM parameter `/skilling/prod/runtime/circuit-open` to `"true"`. When open (`CIRCUIT_OPEN`, cached for 30s in `src/server/settings/ssmSecretsCache.ts`), LLM routes return HTTP `503`.
2. **AWS Budgets Kill Switch**: `skilling-bedrock-monthly` (default `$10`) attaches `SkillingDenyBedrockPolicy` to `SkillingApiLambdaRole` automatically when actual monthly Bedrock spend reaches 100%.

To reset the SSM circuit breaker after investigating a spike, set `/skilling/prod/runtime/circuit-open` back to `"false"` (or delete the parameter) via AWS SSM.

## Related Documentation

- [AWS Serverless Deployment](/skilling/deployment/aws/) — stack configuration, migrations, and CI/CD pipelines.
- [Models, Providers & Credentials](/skilling/guides/models-and-providers/) — provider failover and SSM parameter caching.
