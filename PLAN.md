# Skilling — AWS Architecture, Migration & Operations Plan

**Target:** Single-user, high-reliability, near-`$0.00/month` fixed-cost (`~$0.01/mo` idle / `~$1.70–$3.90/mo` typical solo study) AWS production deployment for **Skilling**, paired with a preserved zero-AWS, zero-Docker local development and test workflow (`npm run dev` + `npm test`).  
**Design Pillars:**
1. **Scale-to-Zero VPC-less Edge & Streaming Compute:** Same-origin Amazon CloudFront (`*.cloudfront.net`) fronting S3 (`SkillingSpaBucket`) and an `arm64` Node.js 22 Lambda Event Function URL (`RESPONSE_STREAM`, `AuthType: AWS_IAM`) via native `awslambda.streamifyResponse` and CloudFront Origin Access Control (OAC).
2. **Dual Local/Cloud Relational Data Layer:** Typed async `DataStore` supporting local `SqliteDataStore` (`better-sqlite3` + `FTS5`) and cloud `DsqlDataStore` (**Amazon Aurora DSQL** Single-Region Multi-AZ, `$0` idle, IAM SigV4 auth, OCC retries, clustered B-tree search index `kb_search_tokens`, and isolated `SkillingBackupBucket` snapshots).
3. **Hybrid Multi-Provider LLM & `$0/mo` Secret Management:** **Amazon Bedrock** primary (`Converse` / `ConverseStream`, `1h` prompt caching, `flex` tier, tagged Application Inference Profiles) **plus** first-class external **Gemini, Anthropic, and OpenAI-compatible** providers backed by **SSM Parameter Store Standard `SecureString`** (`alias/aws/ssm` = `$0.00/mo`), strict HTTPS `openaiBaseUrl` allowlisting, and zero database secrets.
4. **Defense-in-Depth Without Fixed WAF/NAT Fees:** Amazon Cognito `Lite` User Pool (PKCE + mandatory TOTP MFA + Managed Login v2), `<5 ms` cached `aws-jwt-verify`, per-principal token buckets, concurrency caps, a 5-minute CloudWatch → SSM spend circuit breaker, `us-east-1` AWS Budgets, and keyless GitHub Actions OIDC deployments gated by `cdk-nag` and `npm run doctor`.

---

## 1. Target Architecture, Edge & Streaming Compute

### 1.1 Unified Edge & Compute Topology

Skilling deploys in `us-east-1` as a single-origin serverless web application behind Amazon CloudFront (`https://<dist-id>.cloudfront.net` by default). Static assets are served from a dedicated private S3 bucket (`SkillingSpaBucket`), while `/api/*` REST and Server-Sent Events (SSE) requests stream directly from a VPC-less `arm64` AWS Lambda Function URL—both locked down with CloudFront **Origin Access Control (OAC)** SigV4 signing.

```text
Browser (React 19 + React Router v7 + Astryx v0.7.15 SPA)
  │  HTTPS (TLS 1.2/1.3, IPv4 + IPv6)
  │  + Authorization: Bearer <Cognito 15m Access JWT>
  │  + x-amz-content-sha256: <Web Crypto SHA-256 hex> (on POST / PUT / PATCH)
  ▼
Amazon CloudFront (PriceClass_100, AWS Shield Standard L3/L4 included, $0/mo fixed)
  ├── Behavior 1: /api/*
  │     • ViewerProtocolPolicy: HTTPS_ONLY | AllowedMethods: ALL | Compress: false
  │     • CachePolicy: CachingDisabled | OriginRequestPolicy: AllViewerExceptHostHeader
  │     • ResponseHeadersPolicy: SkillingApiSecurityHeadersPolicy
  │     • Origin: Lambda Function URL OAC (SigV4 AWS_IAM, readTimeout: 60s)
  │     ▼
  │   AWS Lambda Event Function (nodejs22.x, arm64, 512 MB, timeout: 120s, VPC-less)
  │     • InvokeMode: RESPONSE_STREAM + native awslambda.streamifyResponse HTTP bridge
  │     • Outbound TLS 1.2+ / IAM SigV4 (no VPC, no NAT Gateway, no VPC Endpoints):
  │         ├── Amazon Cognito JWKS (cached in-memory JWT verification via aws-jwt-verify)
  │         ├── Amazon Aurora DSQL (PostgreSQL wire protocol over TLS + 15m DsqlSigner token)
  │         ├── Amazon Bedrock Runtime (Converse / ConverseStream via tagged App Profiles)
  │         └── AWS SSM Parameter Store Standard SecureString (alias/aws/ssm = $0/mo)
  │               ├── /skilling/prod/runtime/circuit-open (30s cached spend kill-switch)
  │               └── /skilling/prod/providers/* (10m cached keys) ──▶ Gemini / Anthropic / OpenAI HTTPS APIs
  │
  ├── Behavior 2: /assets/*
  │     • ViewerProtocolPolicy: REDIRECT_TO_HTTPS | AllowedMethods: GET, HEAD | Compress: true
  │     • CachePolicy: CachingOptimized (1-year immutable Vite content-hashed JS/CSS chunks)
  │     • Origin: S3 Bucket OAC (SigV4) ──▶ SkillingSpaBucket (Vite dist/ ONLY)
  │
  └── Behavior 3: Default (*)
        • ViewerProtocolPolicy: REDIRECT_TO_HTTPS | AllowedMethods: GET, HEAD | Compress: true
        • Viewer-Request CloudFront Function (cloudfront-js-2.0): extensionless SPA paths ──▶ /index.html
        • CachePolicy: CachingDisabled (serves fresh no-cache index.html on deploy)
        • ResponseHeadersPolicy: SkillingSpaSecurityHeadersPolicy (CSP for Astryx/StyleX + Cognito)
        • Origin: S3 Bucket OAC (SigV4) ──▶ SkillingSpaBucket (SSE-S3, BlockPublicAccess.BLOCK_ALL)

Isolated Scheduled DR Plane (Zero CloudFront OAC):
  EventBridge Scheduler (cron(0 8 * * ? *)) ──▶ SkillingBackupExportFn (skilling_backup SELECT-only role)
                                                  ──▶ SkillingBackupBucket (private .json.gz, 90d expiry)
```

#### Why VPC-less Networking Is Mandatory for Cost and Streaming Reliability
1. **Eliminates `$30–$65+/mo` Idle Network Fees:** Cognito JWKS, Aurora DSQL, Amazon Bedrock, and SSM Parameter Store all authenticate over regional TLS endpoints with IAM SigV4. Running Lambda **outside a VPC** avoids NAT Gateways (`~$32.85/mo` per AZ) and VPC Interface Endpoints (`~$7.30/endpoint/AZ/mo`).
2. **Required for Function URL Response Streaming:** Lambda Function URL `RESPONSE_STREAM` mode is **not supported for VPC-attached functions** and avoids VPC ENI attachment latency.

### 1.2 Service Selection & Compute Trade-off Matrix

| Layer | Selected Service | Why It Fits Skilling | Alternatives & Why Rejected (or When to Reconsider) |
| :--- | :--- | :--- | :--- |
| **Edge & Static UI** | **Amazon CloudFront + S3 General Purpose (`SkillingSpaBucket`)** | Same-origin routing (`/*` to S3 OAC, `/api/*` to Function URL OAC) eliminates CORS, enforces HTTPS, and injects custom CSP headers within the Always Free tier (`1 TB` + `10M` req/mo). | S3 Static Website Hosting lacks HTTPS, OAC, and `/api/*` routing. Archive/IA S3 classes add minimum-duration/retrieval fees on `<128 KB` assets. |
| **Backend Compute** | **AWS Lambda Event Function (`On-Demand`, `nodejs22.x`, `arm64`, `512 MB`) + Function URL (`RESPONSE_STREAM`, `AWS_IAM`) + Native `awslambda.streamifyResponse`** | Native chunked SSE (`120s` timeout), cryptographic CloudFront OAC (`0` invocations on direct URL bypass), zero external layers, Multi-AZ by default, and Always Free `1M` req + `400,000 GB-s/mo` (`~222 hrs/mo` active streaming at `512 MB` = **`$0.00/mo`**). | **AWS Lambda Web Functions (`aws lambda-web`):** Rejected—lacks `AWS_IAM` / CloudFront OAC origin auth and lacks CDK L2 constructs (`cdk-nag` gap). **Lambda Web Adapter Layer:** Fallback only—adds external layer (`753240598075`), `+50–120 ms` cold start, and `/` `404` or `/api/health` DSQL `SELECT 1` readiness-probe traps. **API Gateway HTTP API:** 30s hard cap, no SSE streaming. **API Gateway REST API:** `~$3.50/M` req. **ECS Fargate / Express Mode** *(App Runner sunset April 30, 2026)*: `~$20–$30+/mo` 24/7 floor. **Lambda Managed Instances / EC2 `t4g.nano`:** Non-zero hourly floor and single-AZ/patching toil. |
| **Database** | **Amazon Aurora DSQL** (Single-Region Multi-AZ) + Local **SQLite (`better-sqlite3`)** | 3-AZ synchronous durability (`99.99%` SLA), VPC-less IAM auth, instant scale-to-zero (`$0` idle), Always Free `100,000 DPUs + 1 GiB/mo`, paired with `<2 ms` offline SQLite dev/tests. | **Aurora PostgreSQL Serverless (`0 ACU`):** Reconsider only if adding `pgvector` embeddings or PL/pgSQL triggers (adds auto-pause resume lag). **DynamoDB:** Poor fit for relational subskill/cohort/KB joins. |
| **Authentication** | **Amazon Cognito User Pool (`Lite` tier, Managed Login v2)** | `AllowAdminCreateUserOnly`, mandatory Software TOTP MFA (`$0/mo`), PKCE (`S256`), 15m access tokens, rotating refresh tokens, Always Free `10,000 MAUs/mo`, no Identity Pool needed. | Cognito `Plus` tier / SMS MFA add avoidable monthly fees; custom auth adds credential/reset liability. |
| **LLM & Secrets** | **Amazon Bedrock** (IAM Role) **+ External Gemini / Anthropic / OpenAI** via **SSM Parameter Store Standard `SecureString`** | Zero-key Bedrock primary (`1h` cache + `flex` tier) plus full runtime multi-provider choice and cross-provider failover at **`$0.00/mo` secret storage cost** (`alias/aws/ssm`). | **AWS Secrets Manager** adds `$0.40/secret/mo` (`$1.20–$1.60/mo` idle) with no auto-rotation benefit for static personal provider keys. **KMS CMK** adds `$1.00/mo` fixed cost. |
| **IaC & CI/CD** | **AWS CDK (TypeScript)** + **GitHub Actions OIDC** | Two-stack stateful isolation (`SkillingStatefulStack` + `SkillingAppStack`), compile-time `cdk-nag` checks, `npm run doctor` Astryx gate, and keyless OIDC deploys. | Console configuration or `--hotswap` prod deploys cause drift and security regressions. |

### 1.3 CloudFront → Lambda Function URL OAC (`AWS_IAM`) & Payload Signing

Locking down `https://<url-id>.lambda-url.<region>.on.aws` behind CloudFront OAC requires addressing **two mandatory AWS mechanics**:

1. **Dual Resource-Based Policy Actions (`lambda:InvokeFunctionUrl` + `lambda:InvokeFunction`):**
   Invoking an `AWS_IAM` Function URL via CloudFront OAC requires **both** permissions—granting only `lambda:InvokeFunctionUrl` fails with `403 Forbidden`. Both statements must restrict `Principal: { "Service": "cloudfront.amazonaws.com" }` with confused-deputy conditions `AWS:SourceArn` (exact CloudFront distribution ARN) and `AWS:SourceAccount`:
   - `Action: "lambda:InvokeFunctionUrl"` (`FunctionUrlAuthType: "AWS_IAM"`)
   - `Action: "lambda:InvokeFunction"` with condition `"Bool": { "lambda:InvokedViaFunctionUrl": "true" }`
   - Enforce a `Template.fromStack` unit test in `infra/test/skilling-stacks.test.ts` asserting both `AWS::Lambda::Permission` resources exist (adding explicit `apiFunction.addPermission("AllowCloudFrontInvokeFunction", { ..., invokedViaFunctionUrl: true })` if omitted by the installed `aws-cdk-lib` version).

2. **`POST` / `PUT` / `PATCH` `x-amz-content-sha256` Payload Hash (`Browser Web Crypto`):**
   - Lambda SigV4 rejects `UNSIGNED-PAYLOAD`. While CloudFront automatically signs empty payloads on `GET`/`HEAD`/`DELETE`, **CloudFront streams `POST`/`PUT`/`PATCH` viewer bodies without buffering/hashing them**, returning `403 InvalidSignatureException` unless the request carries `x-amz-content-sha256: <hex-sha256-of-body>`.
   - Note that a `cloudfront-js-2.0` CloudFront Function **cannot** compute this header because CloudFront Functions have no access to `request.body`, and Lambda@Edge (`includeBody: true`) has no Free Tier and a `1 MB` body cap.
   - **Solution (`$0.00/mo`, `0 ms` edge latency):** Compute `x-amz-content-sha256` via browser Web Crypto (`crypto.subtle.digest("SHA-256", bytes)`) inside [`src/client/api/client.ts`](file:///home/jcampbell/Public/skilling/src/client/api/client.ts) for both `requestJson` and `streamSocraticTurn` (`POST /api/sessions/:id/messages`), forwarded by `AllViewerExceptHostHeader`:
     ```ts
     const EMPTY_SHA256 =
       "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

     async function sha256Hex(payload: string): Promise<string> {
       if (!payload) return EMPTY_SHA256;
       const bytes = new TextEncoder().encode(payload);
       const digest = await crypto.subtle.digest("SHA-256", bytes);
       return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
     }
     ```
   - For bodyless `POST` routes (`POST /api/sessions/:id/close`, `POST /api/cohorts/:subskillId/synthesize`), explicitly send `body: "{}"` (or `""` paired with `EMPTY_SHA256`) so `Content-Length` and `x-amz-content-sha256` always match. Local Vite `/api` proxy ignores the header cleanly. Optionally attach a defense-in-depth `X-Origin-Verify` custom origin header verified via `crypto.timingSafeEqual` in `src/server/app.ts`.

### 1.4 CloudFront Behaviors, `SpaRewriteFunction` & Custom Security Headers

**Never configure distribution-wide `customErrorResponses` (`403/404 -> /index.html (200)`):** CloudFront `errorResponses` apply across *all* origins, which would overwrite `/api/*` `403`/`404` JSON errors and missing JS chunks with `200 OK` HTML. Instead, configure three ordered cache behaviors:

| Precedence | Path Pattern | Origin | Allowed Methods | Viewer Protocol | Cache Policy | Origin Request Policy | Viewer-Request CF Function | `compress` |
| :---: | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :---: |
| **1** | `/api/*` | `FunctionUrlOrigin` (OAC) | `ALLOW_ALL` | `HTTPS_ONLY` | `CACHING_DISABLED` | `ALL_VIEWER_EXCEPT_HOST_HEADER` | *None* | **`false`** *(no SSE buffering)* |
| **2** | `/assets/*` | `S3BucketOrigin` (OAC) | `ALLOW_GET_HEAD` | `REDIRECT_TO_HTTPS` | `CACHING_OPTIMIZED` (1-yr immutable) | *None* (S3 OAC default) | *None* *(real `404` on missing chunk)* | `true` |
| **3** | `Default (*)` | `S3BucketOrigin` (OAC) | `ALLOW_GET_HEAD` | `REDIRECT_TO_HTTPS` | `CACHING_DISABLED` | *None* (S3 OAC default) | **`SpaRewriteFunction` (`cloudfront-js-2.0`)** | `true` |

- **`SpaRewriteFunction` (`infra/cloudfront/spaRewrite.js`, `cloudfront-js-2.0`, attached only to `Default (*)`):** Passes through `/api/*`, non-`GET`/`HEAD` methods, and root files containing `.` (`/favicon.ico`, `/robots.txt`), rewriting extensionless SPA routes (`/`, `/learn/:topicId`, `/review/study`, `/kb/:slug` where `slugifyTitle` restricts slugs to `[a-z0-9-]+`, `/settings`, `/auth/callback`) to `/index.html` (`2,000,000` invocations/mo Always Free = `$0.00/mo`).
- **Zero-Downtime Lazy-Chunk Upload Sequence:** Because Astryx v0.7.15 code-splits overlays (`BottomSheet-*.js`, `TimestampHoverCard-*.js`, `ItemSwipeLayer-*.js`, `ProgressBarMarkTooltip-*.js`), CI deploys `dist/` in strict order:
  1. Additive `aws s3 sync dist/assets/ s3://$SKILLING_SPA_BUCKET/assets/ --cache-control "public, max-age=31536000, immutable"` (no `--delete`, avoiding `ChunkLoadError` in open tabs; prune chunks `>14 days` old separately).
  2. `aws s3 cp dist/index.html s3://$SKILLING_SPA_BUCKET/index.html --cache-control "no-cache, no-store, must-revalidate" --content-type "text/html; charset=utf-8"`.
  3. `aws cloudfront create-invalidation --distribution-id $DIST_ID --paths "/index.html"` (`1` of `1,000` free paths/mo = `$0.00/mo`).
- **Custom `ResponseHeadersPolicy` Constructs (`$0.00/mo`):** AWS's managed `SecurityHeadersPolicy` omits `Content-Security-Policy` entirely. Provision two custom policies verified against [`dist/index.html`](file:///home/jcampbell/Public/skilling/dist/index.html), Astryx [`Theme.js`](file:///home/jcampbell/Public/skilling/node_modules/@astryxdesign/core/dist/theme/Theme.js), `@stylexjs/stylex` runtime `<style>` injection, [`astryx-themes.js`](file:///home/jcampbell/Public/skilling/astryx-themes.js) Google Fonts `Figtree` import, and Cognito PKCE:
  - **`SkillingSpaSecurityHeadersPolicy` (`Default (*)` + `/assets/*`):** `Strict-Transport-Security: max-age=63072000; includeSubDomains; preload`, `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: strict-origin-when-cross-origin`, `Permissions-Policy: camera=(), microphone=(), geolocation=(), payment=()`, and CSP:
    ```text
    default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' data: https://fonts.gstatic.com; img-src 'self' data: blob:; connect-src 'self' https://<cognito-domain>.auth.<region>.amazoncognito.com https://cognito-idp.<region>.amazonaws.com; frame-ancestors 'none'; base-uri 'self'; object-src 'none'; form-action 'self' https://<cognito-domain>.auth.<region>.amazoncognito.com; upgrade-insecure-requests
    ```
  - **`SkillingApiSecurityHeadersPolicy` (`/api/*`):** `Strict-Transport-Security`, `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`, preserving origin `Cache-Control: no-cache, no-transform` (`override: false`).

### 1.5 Lambda Sizing, `esbuild` Bundling, Handler Bridge & SSE Reliability

- **Right-Sized `NodejsFunction` (`SkillingApiLambda`):** `Runtime.NODEJS_22_X`, `Architecture.ARM_64`, `memorySize: 512` (`~0.30 vCPU` cuts TLS/JWKS/DSQL cold-start init to `~180–280 ms` while keeping `~222 hours/mo` inside Always Free), `timeout: Duration.seconds(120)`, `512 MB` `/tmp`, **zero Provisioned Concurrency**.
- **`esbuild` ESM Bundling Rules:**
  1. **Exclude native `better-sqlite3`:** Load `better-sqlite3` via dynamic `await import("better-sqlite3")` only when `SKILLING_DB_DRIVER !== "dsql"` and set `bundling.externalModules: ["better-sqlite3"]` (`< 600 KB` zip, zero `.node` addon or React/Astryx leakage).
  2. **Bundle pinned `@aws-sdk/*` clients:** Tree-shake `@aws-sdk/client-bedrock-runtime`, `@aws-sdk/client-ssm`, and `@aws-sdk/dsql-signer` into the bundle so newer fields (`cachePoint` `ttl: "1h"`, `serviceTier: { type: "flex" }`) never depend on base-image SDK versions.
  3. **ESM `createRequire` banner for `pg`:** Because [`package.json`](file:///home/jcampbell/Public/skilling/package.json) uses `"type": "module"`, inject `banner: "import { createRequire as __skillingCreateRequire } from 'node:module'; const require = __skillingCreateRequire(import.meta.url);"` under `OutputFormat.ESM` (`minify: true`, `sourceMap: false`, `target: "node22"`).
  4. **Warm-Sandbox Reuse:** Instantiate `CognitoJwtVerifier`, `BedrockRuntimeClient`, `SSMClient` (with `NodeHttpHandler` `keepAlive: true`—do not set legacy SDK v2 `AWS_NODEJS_CONNECTION_REUSE_ENABLED`), external LLM SDK clients, and the DSQL `pg.Pool` at module scope; call `net.setDefaultAutoSelectFamilyAttemptTimeout(500)` once at init to avoid Node.js 22 Happy Eyeballs stalls.
- **Native `awslambda.streamifyResponse` Bridge (`src/server/lambda.ts`):**
  - Extract `createAppHandler(options)` in [`src/server/app.ts`](file:///home/jcampbell/Public/skilling/src/server/app.ts) while keeping `createAppServer` for [`src/server/index.ts`](file:///home/jcampbell/Public/skilling/src/server/index.ts) (`HOST ?? "127.0.0.1"`, `PORT || 3001`, `staticDir` disabled when `SKILLING_CLOUD_MODE === "true"`).
  - In `src/server/lambda.ts`, map Function URL Payload v2.0 (`event.requestContext.http.method`, `event.rawPath` + `event.rawQueryString`, rejoined `cookie: event.cookies.join("; ")`, decoded `Readable` body stream), strip hop-by-hop headers (`connection`, `transfer-encoding`, `keep-alive`) before `awslambda.HttpResponseStream.from(responseStream, { statusCode, headers })` to prevent HTTP/2 framing errors, and wire `responseStream.on("close", () => abortController.abort())` so client disconnects immediately stop upstream LLM generation and Lambda billing.
- **Coordinated End-to-End SSE Streaming Hierarchy (`POST /api/sessions/:id/messages`):**
  ```text
  Browser fetch AbortController (120s max turn + manual Stop)
    └──▶ CloudFront FunctionUrlOrigin readTimeout: 60s (measures max gap BETWEEN chunks, not total stream)
           └──▶ Server SSE Heartbeat (: keepalive\n\n every 15s) + <30ms header flush after DSQL session check
                  └──▶ Upstream LLM SDK AbortSignal.timeout(95_000) (emits structured SSE "error" frame before Lambda cap)
                         └──▶ AWS Lambda hard timeout: 120s
  ```
  Run JWT auth, Zod validation, and the `<15 ms` DSQL session/message write **before** calling [`initSseStream`](file:///home/jcampbell/Public/skilling/src/server/httpUtils.ts) (preserving clean `401`/`404`/`409` JSON statuses), then flush `200 text/event-stream` + `: connected\n\n` immediately before starting the upstream LLM call and send `: keepalive\n\n` every `15s` until `finally { clearInterval(timer); stream.close(); }`.

---

## 2. Dual Local/Cloud Data Layer (`SQLite` + `Aurora DSQL`)

### 2.1 Dual `DataStore` Architecture (`SqliteDataStore` + `DsqlDataStore`)

Rather than removing `better-sqlite3` (which would break zero-AWS `npm run dev` and slow `<2 ms` `:memory:` Vitest suites by 50–100× under WASM `PGlite` while masking DSQL-specific `CREATE INDEX ASYNC` / trigger / multi-DDL rules), place the abstraction boundary at **typed, asynchronous domain repositories** (`src/server/db/types.ts`):

- **`SKILLING_DB_DRIVER=sqlite` (default local & `npm test`):** `SqliteDataStore` wraps `better-sqlite3` (`data/skilling.db` or `:memory:`), `PRAGMA foreign_keys = ON`, and native `FTS5` (`kb_search_fts`).
- **`SKILLING_DB_DRIVER=dsql` (AWS production):** `DsqlDataStore` uses `node-postgres` (`pg.Pool`) + `@aws-sdk/dsql-signer` against **Amazon Aurora DSQL** (Single-Region Multi-AZ in `us-east-1`: 3-AZ active-active `99.99%` SLA, `AWS_OWNED_KMS_KEY` at `$0.00/mo`, Always Free `100,000 DPUs + 1 GiB/mo`, `$0.00` idle).
- **`pg` Aggregate Type Rule:** SQL `COUNT(*)` and `SUM(...)` return `bigint` (`OID 20`), which `pg` serializes as a JS `string` (breaking Zod `z.number()` schemas in [`src/shared/contracts.ts`](file:///home/jcampbell/Public/skilling/src/shared/contracts.ts)). Every DSQL aggregate query must cast explicitly to 32-bit int (`COUNT(*)::int`, `COALESCE(SUM(...), 0)::int`).

### 2.2 Aurora DSQL Schema Adaptations & Deploy-Time Migration Runner

Auditing [`src/server/db/migrations.ts`](file:///home/jcampbell/Public/skilling/src/server/db/migrations.ts) against Aurora DSQL's PostgreSQL 16 wire-compatible engine requires six targeted DDL adaptations in `src/server/db/dsqlMigrations.ts`:

| Schema Feature in `migrations.ts` | Aurora DSQL Engine Rule | Production `dsqlMigrations.ts` Adaptation |
| :--- | :--- | :--- |
| `schema_migrations` (`INTEGER PRIMARY KEY AUTOINCREMENT`) | SQLite-only syntax rejected by DSQL. | `schema_migrations (name TEXT PRIMARY KEY, applied_at TEXT NOT NULL)`; keep UUID `TEXT PRIMARY KEY` (clustered B-tree under `C` collation) on all entity tables. |
| `REAL` FSRS columns (`stability`, `difficulty`, `stability_after`, `difficulty_after`) | PostgreSQL `REAL` is 4-byte `float4` (vs SQLite 8-byte float64). | Use **`DOUBLE PRECISION`** (`float8`) on `flashcards`, `card_reviews`, and `kb_search_tokens.score` so `ts-fsrs` math matches JS/SQLite bit-for-bit. |
| `app_settings` table | Must never store plaintext provider keys in cloud mode. | Add engine-enforced **`CHECK (key NOT LIKE 'api_key_%')`** on `app_settings.key`. |
| Secondary indexes (`CREATE INDEX IF NOT EXISTS ...`) | Blocking `CREATE INDEX` is rejected in DSQL. | Convert all indexes to **`CREATE INDEX ASYNC IF NOT EXISTS ...`**, adding covering `INCLUDE (level, kb_status)` on `idx_subskills_topic_order`, `INCLUDE (fsrs_state, stability, consecutive_correct)` on `idx_flashcards_subskill_status`, and parent-lookup indexes for chunked deletes (`misconceptions(topic_id)`, `misconceptions(session_id)`, `flashcards(topic_id, status, due_at)`, `flashcards(source_session_id)`, `kb_sections(subskill_id)`). |
| `REFERENCES ... ON DELETE CASCADE / SET NULL` (`16` FK clauses) | DSQL FKs add snapshot-read DPUs, increase `40001` (`OC000`) aborts, and hard-fail `ON DELETE CASCADE` with `SQLSTATE 54000` above **3,000 mutated rows / 10 MiB** per transaction. | **Omit DDL `REFERENCES` in DSQL**; enforce deterministic chunked (`<= 500` rows/tx) leaf-to-root deletes in repositories while keeping `PRAGMA foreign_keys = ON` in `SqliteDataStore` contract tests. |
| `kb_search_fts USING fts5` + 4 `CREATE TRIGGER` statements + multi-DDL transaction | DSQL lacks `FTS5`, `tsvector`/`ts_rank`, `GIN`, `pg_trgm`, and `CREATE TRIGGER`, and allows **at most 1 DDL statement per transaction** (no DDL+DML mixing). | Replace `FTS5`/triggers with **`kb_search_tokens`** synced inside KB repository transactions; split `DSQL_MIGRATIONS` into an array of standalone single-DDL statements. |

#### Deploy-Time Migration & Role-Mapping Runner (`npm run db:migrate:dsql`)
Never execute DDL on Lambda cold start (which would require `dsql:DbConnectAdmin` on the public API Lambda and trigger `OC001` catalog invalidation storms). Run `npm run db:migrate:dsql` in CI under `SkillingGitHubDeployRole` (`dsql:DbConnectAdmin`) **immediately after `cdk deploy SkillingStatefulStack SkillingAppStack`** (so both `SkillingDsqlCluster` and the Lambda IAM roles already exist):
1. Create `schema_migrations` in a standalone auto-committed DDL query, then read applied migration names in a separate `SELECT`.
2. Execute each unapplied DDL string sequentially outside `BEGIN/COMMIT`. When `CREATE INDEX ASYNC` returns a `job_id`, await `CALL sys.wait_for_job($1)` with fallback polling on `sys.jobs`, and verify **zero** rows have `indisvalid = false` in `pg_index` (`JOIN pg_class` / `pg_namespace WHERE nspname = 'public'`) before recording `INSERT INTO schema_migrations` in a separate DML query.
3. Idempotently bootstrap least-privilege PostgreSQL roles (`ensureAppRuntimeRoles`): check `pg_roles` first (tolerating `42710` `duplicate_object` since DSQL has no `CREATE ROLE IF NOT EXISTS`), run standalone `GRANT USAGE ON SCHEMA public`, `GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO skilling_app` (for `SkillingApiLambdaRole`), `GRANT SELECT ON ALL TABLES IN SCHEMA public TO skilling_backup` (for `SkillingBackupLambdaRole`), and check `sys.iam_pg_role_mappings` before issuing `AWS IAM GRANT <pg_role> TO '<iam_role_arn>'`.

### 2.3 Application-Level Referential Integrity & 3,000-Row-Safe Deletes

Repository delete methods enforce exact parity with SQLite's `CASCADE` / `SET NULL` semantics while staying well below DSQL's 3,000-row / 10 MiB transaction limit (never using `ctid`, which DSQL does not support):
- **`deleteTopic(topicId)` leaf-to-root order (chunked `<= 500` PK rows/tx):** `kb_search_tokens` → `kb_revisions` → `kb_sections` → `kb_articles` → `card_reviews` → `flashcards` → `misconceptions` → `messages` → `sessions` → `subskills` → `topics`.
- **`deleteSubskill(subskillId)`:** Null out `subskills.parent_subskill_id`, `sessions.focus_subskill_id`, `messages.subskill_id`, `kb_sections.subskill_id`, and `topics.current_subskill_id`; cascade-delete `card_reviews` → `flashcards` → `misconceptions` → `subskills`.
- **`deleteFlashcard(cardId)`:** Delete `card_reviews WHERE flashcard_id = $1`, then `flashcards WHERE id = $1` inside one transaction.

### 2.4 Zero-Cost Clustered B-Tree Full-Text Search (`kb_search_tokens`)

Because Aurora DSQL lacks `to_tsvector`/`GIN`/`pg_trgm` and OpenSearch adds `$43+/mo` fixed cost, Skilling exploits DSQL's index-organized primary keys (`C` byte-order collation) via:
```sql
CREATE TABLE IF NOT EXISTS kb_search_tokens (
  token TEXT NOT NULL,
  doc_id TEXT NOT NULL,
  doc_kind TEXT NOT NULL CHECK (doc_kind IN ('section', 'overview')),
  article_id TEXT NOT NULL,
  section_id TEXT,
  score DOUBLE PRECISION NOT NULL,
  PRIMARY KEY (token, doc_id)
);
```
- **Indexing (`src/server/kb/searchTokenizer.ts`):** Splits Markdown/code identifiers (`camelCase`, `snake_case`, plus compound tokens), lowercases, removes stopwords, applies Porter suffix stemming, scores fields via $\sum w_f \cdot (1 + \ln(\text{tf}_{t,f}))$ (`article_title=4.0`, `section_title=3.0`, `overview=2.0`, `pitfalls=1.5`, `card_fronts=1.2`, `body=1.0`), and retains the **top 250 tokens per doc** (`<= 500` row mutations per section edit, `< 18 MB` for 1,000 sections). Updated transactionally inside `DsqlKnowledgebaseRepository` (`upsertSection`, `updateArticle`, `deleteSection`, `restoreRevision`; slug-only changes need zero re-indexing since `article_slug` joins via `kb_articles`).
- **Querying (`GET /api/kb?q=...`):** Single-digit-ms clustered PK lookups (`st.token IN ($1, ...)` plus trailing-term prefix range `st.token >= $p AND st.token < $p_upper` for Astryx `PowerSearch` typeahead) ranked by `SUM(st.score) * (1.0 + 0.25 * COUNT(DISTINCT st.token))`, with bounded `ILIKE ... ESCAPE '\'` fallback for symbol-only queries (e.g. `::1`) and `GET /api/cards?q=...`.

### 2.5 OCC Transaction Retries (`withDsqlTransaction`) & Warm `pg.Pool` Lifecycle

- **`withDsqlTransaction` (`src/server/db/dsqlTransaction.ts`):** Wraps `BEGIN` / `COMMIT` with up to `5` full-jitter exponential-backoff retries (`baseDelayMs: 25`, `maxDelayMs: 1000`) on `SQLSTATE 40001` (`OC000` data conflict / `OC001` schema catalog refresh) and transient socket codes (`08006`, `08003`, `57P01`—passing `client.release(true)` to evict broken sockets). Also handle `23505` unique collisions on topic `slug` generation and `(session_id, seq)` message allocation.
- **3-Phase DB-Free LLM Rule (Mandatory):** **Never hold a DSQL transaction open across an LLM call**, and never mutate outer state or emit SSE chunks inside a `withDsqlTransaction` callback:
  1. *Phase A (`<15 ms` DSQL write/read):* Persist learner message (`COALESCE(MAX(seq), 0)::int + 1`) and read session/subskill state; release pooled client.
  2. *Phase B (`1–30 s` DB-free LLM call):* Stream `ConverseStream` / external provider or run JSON extraction/synthesis in memory.
  3. *Phase C (`<20 ms` atomic DSQL commit):* Persist assistant message, subskill level/check updates, misconceptions, draft cards, or `kb_revisions` + `kb_sections` + `kb_search_tokens`.
- **Warm `pg.Pool` + `DsqlSigner` (`src/server/db/dsqlPool.ts`):**
  - Configure `DsqlSigner({ hostname: endpoint, region, expiresIn: 900 })` at module scope and pass a dynamic async `password: () => user === "admin" ? signer.getDbConnectAdminAuthToken() : signer.getDbConnectAuthToken()` callback to `new Pool({ host, port: 5432, database: "postgres", user, ssl: { rejectUnauthorized: true }, max: 4, idleTimeoutMillis: 30_000, connectionTimeoutMillis: 5_000, maxLifetimeSeconds: 3_000, keepAlive: true })` plus `pool.on("error", ...)` so pooled sockets recycle cleanly at **50 minutes** before Aurora DSQL's hard **60-minute** connection cutoff.
  - **Health Check Hygiene:** `GET /api/health` returns `{ ok: true, timestamp }` with **`0` database queries** so uptime probes never burn Always Free DPUs; expose authenticated `GET /api/health?deep=1` (`/api/health/ready`) when an explicit `SELECT 1` DSQL check is needed.

### 2.6 S3 Bucket Isolation (`SkillingSpaBucket` vs `SkillingBackupBucket`) & 3-Tier DR

- **Critical Security Isolation:** Never write `.json.gz` database exports into `SkillingSpaBucket`—CloudFront's `Default (*)` behavior grants OAC `s3:GetObject` on `/*` and `SpaRewriteFunction` passes any URI containing `.` straight through to S3, which would expose backups publicly! Provision two strictly separated buckets in `SkillingStatefulStack` (`$0` per-bucket fee):
  1. **`SkillingSpaBucket`:** Vite `dist/` assets only; CloudFront OAC `s3:GetObject`; **zero** permissions on any runtime Lambda role; `SSE-S3`, `BlockPublicAccess.BLOCK_ALL`, `BucketOwnerEnforced`, `enforceSSL: true`, `versioned: false`, 7-day `abortIncompleteMultipartUploadAfter`.
  2. **`SkillingBackupBucket`:** Private logical snapshots only; **zero CloudFront OAC**; `SSE-S3`, `BlockPublicAccess.BLOCK_ALL`, `BucketOwnerEnforced`, `enforceSSL: true`, `RemovalPolicy.RETAIN`, 7-day multipart abort, **`90-day` expiration** on `backups/`.
- **Automated Nightly Portable Snapshots (`< $0.01/mo`):** An **EventBridge Scheduler** schedule (`cron(0 8 * * ? *)`, Always Free `14M` invocations/mo) invokes `SkillingBackupExportFn` (`DSQL_DB_USER="skilling_backup"`, `dsql:DbConnect` + `s3:PutObject` scoped strictly to `SkillingBackupBucket/backups/*`), exporting all 10 domain tables + non-secret `app_settings` (`kb_search_tokens` rebuilt on import) to `backups/skilling-YYYY-MM-DD.json.gz`. Restores directly into local `data/skilling.db` (`npm run db:import-snapshot`) or DSQL in `< 2 minutes`. Optional `skilling:enableAwsBackup` adds managed AWS Backup recovery points (`~$0.01–$0.05/mo` using the default AWS-managed backup key; never create a `$1/mo` CMK or enable paid automated restore testing).

---

## 3. Hybrid Multi-Provider LLM Architecture & `$0/mo` Secret Management

### 3.1 Hybrid Architecture & SSM Parameter Store Standard `SecureString`

In AWS (`SKILLING_CLOUD_MODE=true`), **Amazon Bedrock** is the default zero-key inference engine via `SkillingApiLambdaRole`, while external **Google Gemini** (`@google/genai`), **Anthropic** (`@anthropic-ai/sdk`), and **OpenAI-compatible** (`openai`: OpenAI, OpenRouter, Groq, Together, Fireworks, DeepSeek) providers remain first-class runtime and failover options in `/settings`:

- **Why SSM Parameter Store Standard `SecureString` (`$0.00/mo`):** Stores up to 10,000 `<= 4 KB` parameters at **`$0.00/mo`** encrypted with the free AWS-managed **`alias/aws/ssm`** KMS key (`20,000` free KMS requests/mo), eliminating `$1.20–$1.60/mo` Secrets Manager fees and `$1.00/mo` KMS CMK fees. (Upgrade to Secrets Manager only if an enterprise broker requires scheduled rotation Lambdas or `>4 KB` payloads.)
- **Parameter Hierarchy (Provisioned Out-of-Band via CLI, Never in CloudFormation/Git):**
  - `/skilling/prod/providers/gemini/api-key` (`SecureString`, Standard, `alias/aws/ssm`)
  - `/skilling/prod/providers/anthropic/api-key` (`SecureString`, Standard, `alias/aws/ssm`)
  - `/skilling/prod/providers/openai/api-key` (`SecureString`, Standard, `alias/aws/ssm`)
  - `/skilling/prod/providers/openai/base-url` (`String`, optional operator-pinned HTTPS endpoint)
  - `/skilling/prod/runtime/circuit-open` (`String`, `"true"` / `"false"` spend kill-switch)
  ```bash
  aws ssm put-parameter --name "/skilling/prod/providers/gemini/api-key" \
    --type "SecureString" --tier "Standard" --value "$GEMINI_API_KEY" --overwrite --region us-east-1
  ```
- **Warm-Lambda Singleton Cache (`src/server/settings/ssmSecretsCache.ts`):** Module-scoped `SSMClient({ region, maxAttempts: 3 })` calls `GetParametersByPathCommand({ Path: "/skilling/prod/providers", Recursive: true, WithDecryption: true })` lazily inside request handlers with a **10-minute TTL (`600_000 ms`)**, **negative caching** (empty map cached when no external keys exist), and **single-flight Promise coalescing** (`~90` SSM calls/mo across 30 study sessions = `$0.00/mo`), plus a **30-second TTL** `GetParameterCommand` check (`assertSpendCircuitClosed`, treating `ParameterNotFound` as `"false"`).

### 3.2 Cloud Settings Lockdown & SSRF / Bearer-Token Exfiltration Defense

Auditing [`src/server/settings/settingsRepo.ts`](file:///home/jcampbell/Public/skilling/src/server/settings/settingsRepo.ts), [`src/server/app.ts`](file:///home/jcampbell/Public/skilling/src/server/app.ts), and [`src/server/llm/providers/openaiCompatibleProvider.ts`](file:///home/jcampbell/Public/skilling/src/server/llm/providers/openaiCompatibleProvider.ts) requires four cloud-mode security controls:

1. **Zero Database Secrets & Zero Key-Hint Leakage:** In `SKILLING_CLOUD_MODE=true`, `PUT /api/settings` rejects non-empty `input.apiKeys` and `POST /api/settings/test-llm` rejects client `input.apiKey` with `400 CLOUD_SECRETS_READONLY` (backed by DSQL's `CHECK (key NOT LIKE 'api_key_%')`). `GET /api/settings` returns `source: "iam" | "ssm" | "none"` with **`hint: null`** (never exposing trailing 4 key chars in cloud mode), while non-secret preferences (`llm_provider`, `llm_model*`, `llm_fallback_provider`, `llm_fallback_model`, allowlisted `openai_base_url`, `retention_preset`, `theme_slug`, `color_mode`) persist in `app_settings`.
2. **Strict HTTPS `openaiBaseUrl` Allowlist (`src/server/settings/urlAllowlist.ts`):** Blocking private IPs alone is insufficient: `isLocalOpenAICompatibleUrl()` currently permits keyless `localhost`/`127.0.0.1`/`::1` (exposing Lambda Runtime API `127.0.0.1:9001`, extensions `:2773`, and IMDS `169.254.169.254` / `[fd00:ec2::254]`), while an arbitrary HTTPS `baseUrl` on `POST /api/settings/test-llm` would exfiltrate `Authorization: Bearer <SSM_OPENAI_KEY>` to an attacker host! In cloud mode:
   - Return `false` from `isLocalOpenAICompatibleUrl()`.
   - Enforce `validateCloudOpenAIBaseUrl()` across **all three** paths (`PUT /api/settings`, `POST /api/settings/test-llm`, and `openaiCompatibleProvider.ts` `buildClient()`): require `https:`, default port (`""` or `"443"`), no credentials/query/hash, no IP literals/localhost, and exact normalized origin+path match against `CLOUD_OPENAI_ENDPOINT_ALLOWLIST` (`https://api.openai.com/v1`, `https://openrouter.ai/api/v1`, `https://generativelanguage.googleapis.com/v1beta/openai`, `https://api.groq.com/openai/v1`, `https://api.together.xyz/v1`, `https://api.fireworks.ai/inference/v1`, `https://api.deepseek.com/v1`, or SSM-pinned `/openai/base-url` / `OPENAI_ALLOWED_HOSTS`).
3. **Read-Only Runtime SSM Posture:** Keep `SkillingApiLambdaRole` strictly read-only on SSM (`ssm:GetParameter*` only; no `PutParameter`/`DeleteParameter`).
4. **Astryx-Compliant Cloud Settings UI ([`src/client/pages/SettingsPage.tsx`](file:///home/jcampbell/Public/skilling/src/client/pages/SettingsPage.tsx)):** Add `"bedrock"` (`Amazon Bedrock (IAM Role)`) to `LLMProviderIdSchema` & `PROVIDER_OPTIONS`. When `settings.cloudMode === true`, replace free-text `openaiBaseUrl` with an Astryx `<Selector>` over `allowedOpenaiBaseUrls`, replace password `<TextInput>` fields with an Astryx `<List density="balanced">` of `<ListItem>` + `<StatusDot>` + read-only `<Banner status="info">`, and expose a **Fallback Provider** `<Selector>` (passing `npm run doctor` with zero raw `<div>`/`<span>` or hex/px).

### 3.3 Amazon Bedrock Task Routing, `1h` Prompt Caching & Mandatory Guardrails

Route workloads by task inside [`src/server/llm/llmService.ts`](file:///home/jcampbell/Public/skilling/src/server/llm/llmService.ts) via `src/server/llm/providers/bedrockProvider.ts` (`BedrockRuntimeClient` at module scope with `maxAttempts: 5`, `retryMode: "adaptive"`):

| Skilling Operation | Bedrock API | Tagged App Profile → Default System Profile | `serviceTier` | Explicit `maxTokens` | `cachePoint` | Cost & Quota Rationale |
| :--- | :--- | :--- | :--- | :---: | :--- | :--- |
| `streamSocraticTurn` | `ConverseStreamCommand` | `skilling-socratic` → `us.anthropic.claude-sonnet-4-6` *(or value: DeepSeek V3.2 / Mistral Large 3 / Nova Pro / Haiku)* | `{ type: "default" }` | **`1024`** | **`ttl: "1h"`** *(Claude 4.5/4.6; `5m` default on Nova)* | Real-time SSE + 4 state tools; `1024` reserves **62× less TPM** than Claude's 64K default (critical alongside Claude 4.x's **5× output-token TPM burndown**). |
| `extractFlashcardsFromSession` | `ConverseCommand` | `skilling-extraction` → `us.amazon.nova-lite-v1:0` *(or Gemma 4 / Haiku)* | `{ type: "flex" }` *(memoized fallback to `"default"`)* | **`2048`** | **No** *(single call; avoids +25% cache write)* | ~50% `flex` discount on end-of-session JSON card extraction. |
| `synthesizeSubskillSection` | `ConverseCommand` | `skilling-synthesis` → `us.anthropic.claude-sonnet-4-6` | `{ type: "flex" }` *(memoized fallback to `"default"`)* | **`3072`** | **No** | High-rigor Markdown + `userEdited` merge on infrequent cohort graduation at ~50% `flex` discount. |
| `ping` (`testConnection`) | `ConverseCommand` | Active profile / `us.*` model | `{ type: "default" }` | **`8`** | **No** | `15s` connectivity, IAM, and use-case verification. |

#### Four Critical Bedrock Engineering Invariants
1. **`1h` Prompt Caching Token-Floor Alignment (`>= 2,048` Tokens on Claude Sonnet 4.6):**
   - [`.agents/skills/socratic-tutor/SKILL.md`](file:///home/jcampbell/Public/skilling/.agents/skills/socratic-tutor/SKILL.md) alone is `~1,306` tokens—below Claude Sonnet 4.6's **`2,048`-token** minimum cacheable floor (Bedrock silently skips `cachePoint` below the floor!). Because Bedrock Converse evaluates `cachePoint` cumulatively across **`tools -> system -> messages`**, combine static byte-identical `toolConfig.tools` (`set_skill_map`, `record_subskill_check`, `log_misconception`, `set_tutor_phase` = `~550` tokens) + `system[0]` (`SKILL.md` `~1,306` + static Socratic calibration exemplars & command rules `~600` = `~1,906` tokens) = **`~2,450` deterministic tokens** immediately before `system[1]` (`{ cachePoint: { type: "default", ttl: "1h" } }`), placing all dynamic per-turn topic/subskill/misconception state in `system[2]`.
   - Map `BEDROCK_PROFILE_SOCRATIC_ARN` (`application-inference-profile/<id>`) to its target model family to gate `cacheMode`: `"1h"` on Claude 4.5/4.6, `"5m"` (omit `ttl`) on Nova (`1,024–1,536` floor), and `"none"` when `< 4,096` on Haiku 4.5 / Opus 4.5/4.6. Across 20 study sessions/mo, `1h` caching cuts Socratic prefix input spend by **82.3%**.
2. **Untrusted Tool-Output Validation & Prefill-Free JSON (Claude 4.6 Requirement):**
   - Accumulate streamed `contentBlockDelta.delta.toolUse.input` chunks per `contentBlockIndex` and validate on `contentBlockStop` with strict Zod bounds (topic `subskillId` membership, `level` `0..5`) before emitting `state_patch`. If turn 1 stops with `stopReason === "tool_use"` and empty prose after `set_skill_map`, send one `toolResult` continuation (`maxToolRounds = 2`).
   - **Never use assistant message prefill (`{ text: "{" }`)**: Claude 4.6 rejects assistant prefill with HTTP `400 ValidationException`. Use system-prompt JSON instructions + `parseAndValidateJson()`.
3. **Self-Healing `flex` → `default` Service Tier Cache:** Maintain a warm `flexUnsupportedModels = new Set<string>()`; if `ConverseCommand` with `serviceTier: { type: "flex" }` throws `ValidationException` referencing `serviceTier`/`flex`, add the model ID to the set and immediately retry once with `{ type: "default" }`.
4. **Tagged Application Inference Profiles & Pre-Deploy Checks:** Provision 3 `CfnApplicationInferenceProfile` resources in `SkillingStatefulStack` copying from regional `us.*` system profile ARNs (`arn:aws:bedrock:${region}:${account}:inference-profile/us.*`—keeping US data residency while avoiding bare foundation-model `on-demand throughput isn't supported` errors), tagged `Project=skilling` and `Feature=socratic|synthesis|extraction`. Before first deploy, verify regional IDs via `aws bedrock list-inference-profiles --region us-east-1` and submit the one-time Anthropic use-case form (`PutUseCaseForModelAccess`).

### 3.4 Cross-Provider Failover, Circuit Breakers & SDK Socket Reuse

1. **Global SSM Spend Circuit Breaker (`assertSpendCircuitClosed`):** Checked before *every* Bedrock or external LLM call (`30s` warm TTL on `/skilling/prod/runtime/circuit-open`), returning `503 CIRCUIT_OPEN` when tripped while leaving KB browsing and FSRS flashcard reviews live.
2. **Zero-Byte-Emitted SSE Failover Gate:** On transient capacity/network errors (`ThrottlingException`, `ServiceUnavailableException`, `ModelTimeoutException`, HTTP `429`/`500`/`502`/`503`/`504`/`529`, or `12s` TTFB timeout—never `ValidationException`, `AccessDeniedException`, `400`/`401`/`403`, or user abort), fail over to `llm_fallback_provider` + `llm_fallback_model` **only if `emittedAnyEvent === false`**. Never restart a stream on a second model after partial prose or a `state_patch` has been sent. Pair with a 60s warm per-model circuit breaker (`3` consecutive transient failures -> direct failover for `60s`).
3. **External SDK Keep-Alive Pooling:** Cache `@google/genai`, `@anthropic-ai/sdk`, and `openai` client instances at module scope keyed by SHA-256 of `(baseUrl, apiKey)` instead of instantiating per turn.

---

## 4. Authentication, Abuse Defense, Least-Privilege IAM & IaC

### 4.1 Single-User Authentication (`Amazon Cognito Lite` + PKCE + TOTP MFA)

Provision **only a Cognito User Pool** (no Identity Pool) in `SkillingStatefulStack`:
- **Pool Lockdown (`$0.00/mo` `Lite` Tier):** `FeaturePlan: Lite` (`10,000` free MAUs/mo; avoid paid `Plus` `AdvancedSecurityMode`), `selfSignUpEnabled: false` (`AllowAdminCreateUserOnly: true`), `signInAliases: { email: true }`, `AccountRecovery.EMAIL_ONLY`, 12-char complex password policy, `deletionProtection: true`, `RemovalPolicy.RETAIN`, and **mandatory Software TOTP MFA** (`mfa: REQUIRED`, `mfaSecondFactor: { otp: true, sms: false }` = `$0` SMS cost; note CLI gotcha: always set TOTP via `set-user-pool-mfa-config` after `create-user-pool`). Provision the sole user via `aws cognito-idp admin-create-user`.
- **Managed Login v2 + Mandatory `CfnManagedLoginBranding`:** Create a free Cognito prefix domain (`skilling-<hash>.auth.<region>.amazoncognito.com`) with `managedLoginVersion: 2` and **explicitly provision `CfnManagedLoginBranding` (`useCognitoProvidedValues: true`)**—CDK/CloudFormation does not auto-create branding like the console, and omitting it breaks the hosted login UI.
- **Public PKCE Client & Token Rotation Rules:**
  - `generateSecret: false`, Authorization Code Grant + **PKCE (`S256`)** (`openid`, `email`), `accessTokenValidity: 15m`, `idTokenValidity: 15m`, `refreshTokenValidity: 7d`, `enableTokenRevocation: true`, and **Refresh Token Rotation enabled** (`RetryGracePeriodSeconds: 30`).
  - **Critical `aws-auth` Rule:** When Refresh Token Rotation is enabled, **do NOT include `ALLOW_REFRESH_TOKEN_AUTH` in `ExplicitAuthFlows`** (set `ExplicitAuthFlows: ["ALLOW_USER_SRP_AUTH"]` explicitly and refresh via `POST /oauth2/token`). Never run partial `update-user-pool-client` CLI calls (it is a full `PUT` replace).
- **Browser Token Storage, Proactive SSE Refresh & 2-Step Sign-Out:**
  - Because `cloudfront.net` is on the **Mozilla Public Suffix List (PSL)**, `<dist-id>.cloudfront.net` is site-isolated (`eTLD+1`). Store tokens in **`SameSite=Strict; Secure` host-scoped `cookieStorage`** (never `localStorage`).
  - In `src/client/api/client.ts`, when `VITE_AUTH_MODE === "cognito"`, proactively refresh the access token via `/oauth2/token` whenever `exp - now < 120s` before starting any REST or `60–120s` `fetch` SSE request (never use `EventSource`, which lacks `POST` and `Authorization` headers).
  - Sign-out in [`src/client/shell/AppShellFrame.tsx`](file:///home/jcampbell/Public/skilling/src/client/shell/AppShellFrame.tsx) must execute **both** steps: (1) `POST https://<cognito-domain>/oauth2/revoke` + clear `cookieStorage`, then (2) redirect to `https://<cognito-domain>/logout?client_id=<id>&logout_uri=<origin>/` so the Managed Login session cookie is cleared.

### 4.2 Five-Layer WAF-Free Abuse & Financial Protection (`$0.00/mo` Fixed)

Omitting AWS WAF saves **`$8.00/month`** fixed cost while neutralizing volumetric and LLM-spend abuse across five layers:
1. **Layer 1 — CloudFront Edge & `AWS_IAM` OAC:** Blocks invalid methods/headers at CloudFront and rejects direct `*.lambda-url.on.aws` hits at the AWS IAM edge (`403`, `0` Lambda invocations).
2. **Layer 2 — `<5 ms` Cached JWT Gate (`src/server/auth/jwtVerifier.ts`):** Module-scoped `CognitoJwtVerifier.create({ userPoolId, tokenUse: "access", clientId })` (plus optional `ALLOWED_COGNITO_SUB` check) rejects unauthenticated `/api/*` probes in `< 1–5 ms` before reading body streams, opening DSQL sockets, or calling SSM/Bedrock.
3. **Layer 3 — Payload Cap, Per-`sub` Token Bucket & SSE Mutex (`src/server/httpUtils.ts` + `app.ts`):** Tighten `readJsonBody` from `1 MB` to **`64 KB`** default (`256 KB` only on `PATCH /api/kb/sections/:id` and `POST /api/sessions/:id/cards/commit`), calling `req.destroy()` immediately on `413`; enforce per-`sub` token buckets (`6` burst / `12 rpm` on LLM routes; `40` burst / `120 rpm` on CRUD) and max **`2` concurrent active SSE streams** per `sub`.
4. **Layer 4 — Nullable `skilling:reservedConcurrency` & 10/100 Quota Caveat:** `reservedConcurrentExecutions` (`$0/mo`) hard-caps concurrent sandboxes (and `0` acts as an emergency shutoff). **AWS Quota Gotcha:** New AWS accounts often start at a regional Lambda concurrency quota (`L-B99A9384`) of `10` (requiring `10` unreserved; standard `1,000` accounts reserve `100` unreserved), causing CloudFormation to fail with `InvalidParameterValueException` if `reservedConcurrentExecutions: 5` is set before raising quota! Default `"skilling:reservedConcurrency": null` in `cdk.json`, check `aws service-quotas get-service-quota --service-code lambda --quota-code L-B99A9384`, request a free bump to `200` if `<= 100`, then set `5`.
5. **Layer 5 — Two-Speed Financial Circuit Breakers (5-Minute CloudWatch + Daily AWS Budgets):**
   - **Fast (`1–5 min`, `$0.00/mo`):** CloudWatch alarms on `AWS/Bedrock` `OutputTokenCount > 50,000 / 5m` or `AWS/Lambda` `Invocations > 300 / 5m` notify SNS and invoke `SkillingCircuitBreakerFn` (`128 MB`, `arm64`) to set SSM `/skilling/prod/runtime/circuit-open = "true"`, pausing both Bedrock and external SSM-backed LLM calls within `30s`.
   - **Daily (`us-east-1` Billing Control Plane, `$0.00/mo`):** Two `COST` budgets (`skilling-monthly-total` `$15/mo` and `skilling-bedrock-monthly` `$10/mo` filtered to `Amazon Bedrock`), each with separate `ACTUAL > 80%` and `FORECASTED > 100%` direct `EMAIL` notifications, plus optional `AWS::Budgets::BudgetsAction` (`1` of `2` free actions) using `SkillingBudgetActionRole` (`aws:SourceAccount` trust condition; `iam:AttachRolePolicy`/`DetachRolePolicy` scoped strictly to `SkillingApiLambdaRole` + `Condition: { ArnEquals: { "iam:PolicyArn": SkillingDenyBedrockPolicy } }`), plus free **AWS Cost Anomaly Detection** (`>= $2.00` impact).

### 4.3 Least-Privilege IAM Policies & Keyless OIDC CI/CD

#### `SkillingApiLambdaRole` Identity Policy (`SkillingAppStack`)
Trusts `lambda.amazonaws.com` with `StringEquals: { "aws:SourceAccount": "<ACCOUNT_ID>" }` and attaches zero `*` actions and zero unscoped `*` resources (no `AWSLambdaBasicExecutionRole` `logs:CreateLogGroup` on `*`, and zero S3 permissions):

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "CloudWatchLogsWriteScopedGroup",
      "Effect": "Allow",
      "Action": ["logs:CreateLogStream", "logs:PutLogEvents"],
      "Resource": "arn:aws:logs:<REGION>:<ACCOUNT_ID>:log-group:/aws/lambda/skilling-api:*"
    },
    {
      "Sid": "AuroraDsqlIamConnect",
      "Effect": "Allow",
      "Action": ["dsql:DbConnect"],
      "Resource": "arn:aws:dsql:<REGION>:<ACCOUNT_ID>:cluster/<DSQL_CLUSTER_ID>"
    },
    {
      "Sid": "BedrockInvokeAllowedInferenceProfiles",
      "Effect": "Allow",
      "Action": ["bedrock:InvokeModel", "bedrock:InvokeModelWithResponseStream"],
      "Resource": [
        "arn:aws:bedrock:<REGION>:<ACCOUNT_ID>:application-inference-profile/<SOCRATIC_PROFILE_ID>",
        "arn:aws:bedrock:<REGION>:<ACCOUNT_ID>:application-inference-profile/<SYNTHESIS_PROFILE_ID>",
        "arn:aws:bedrock:<REGION>:<ACCOUNT_ID>:application-inference-profile/<EXTRACTION_PROFILE_ID>",
        "arn:aws:bedrock:<REGION>:<ACCOUNT_ID>:inference-profile/us.*"
      ]
    },
    {
      "Sid": "BedrockInvokeAllowedFoundationModelsCrossRegion",
      "Effect": "Allow",
      "Action": ["bedrock:InvokeModel", "bedrock:InvokeModelWithResponseStream"],
      "Resource": [
        "arn:aws:bedrock:*::foundation-model/anthropic.claude-sonnet-*",
        "arn:aws:bedrock:*::foundation-model/anthropic.claude-haiku-*",
        "arn:aws:bedrock:*::foundation-model/amazon.nova-*",
        "arn:aws:bedrock:*::foundation-model/deepseek.*",
        "arn:aws:bedrock:*::foundation-model/mistral.*",
        "arn:aws:bedrock:*::foundation-model/google.gemma-*"
      ]
    },
    {
      "Sid": "SsmReadOnlyExternalProviderSecretsAndRuntimeFlags",
      "Effect": "Allow",
      "Action": ["ssm:GetParameter", "ssm:GetParameters", "ssm:GetParametersByPath"],
      "Resource": [
        "arn:aws:ssm:<REGION>:<ACCOUNT_ID>:parameter/skilling/prod/providers",
        "arn:aws:ssm:<REGION>:<ACCOUNT_ID>:parameter/skilling/prod/providers/*",
        "arn:aws:ssm:<REGION>:<ACCOUNT_ID>:parameter/skilling/prod/runtime",
        "arn:aws:ssm:<REGION>:<ACCOUNT_ID>:parameter/skilling/prod/runtime/*"
      ]
    },
    {
      "Sid": "KmsDecryptDefaultSsmKeyViaSsmOnly",
      "Effect": "Allow",
      "Action": ["kms:Decrypt"],
      "Resource": "arn:aws:kms:<REGION>:<ACCOUNT_ID>:key/*",
      "Condition": {
        "StringEquals": { "kms:ViaService": "ssm.<REGION>.amazonaws.com" },
        "ForAnyValue:StringEquals": { "kms:ResourceAliases": "alias/aws/ssm" },
        "Null": { "kms:ResourceAliases": "false" }
      }
    }
  ]
}
```

- **IAM Subtlety Checklist:**
  1. User-created `CfnApplicationInferenceProfile` ARNs use **`application-inference-profile/<id>`** (`profile.attrInferenceProfileArn`), whereas AWS cross-region profiles use **`inference-profile/us.*`**, and cross-region routing requires wildcard region `*` on allowlisted `arn:aws:bedrock:*::foundation-model/<family>`.
  2. `GetParametersByPath` requires **both** the base ARN (`.../parameter/skilling/prod/providers`) and `/*` child ARN, while `kms:Decrypt` pairs `ForAnyValue:StringEquals` on `kms:ResourceAliases: alias/aws/ssm` with `"Null": { "kms:ResourceAliases": "false" }` and `kms:ViaService` (or exact CMK ARN if `skilling:enableKmsCmk: true`).
  3. **`SkillingBackupLambdaRole`:** Scoped strictly to `dsql:DbConnect` on `<DSQL_CLUSTER_ID>` + `s3:PutObject` on `arn:aws:s3:::<SkillingBackupBucket>/backups/*` + its own `/aws/lambda/skilling-backup:*` log group.
  4. **`SkillingCircuitBreakerRole`:** Scoped strictly to `ssm:PutParameter` on `.../parameter/skilling/prod/runtime/circuit-open` + its own log group.
  5. **`SkillingGitHubDeployRole` (Keyless OIDC):** Trusts `token.actions.githubusercontent.com` (`:aud = sts.amazonaws.com`, `:sub = repo:<owner>/skilling:environment:production`); assumes only CDK bootstrap roles (`cdk-hnb659fds-*`—which structurally blocks accidental `--hotswap` deploys with `AccessDenied`!), `dsql:DbConnectAdmin` on `<DSQL_CLUSTER_ID>` for `npm run db:migrate:dsql`, scoped S3 sync on `SkillingSpaBucket`, and `cloudfront:CreateInvalidation` on the Skilling distribution ARN. Pair with a read-only `SkillingGitHubDiffRole` for PR `cdk diff`.
  6. **Deterministic Verification (`iam-policy-autopilot`):** Validate runtime SDK calls before deploying (never pass `infra/` CDK files):
     ```bash
     uvx iam-policy-autopilot@latest generate-policies \
       src/server/llm/providers/bedrockProvider.ts \
       src/server/settings/ssmSecretsCache.ts \
       src/server/db/dsqlPool.ts \
       --region us-east-1 --account <ACCOUNT_ID> \
       --service-hints bedrock bedrock-runtime ssm dsql --pretty
     ```

### 4.4 AWS CDK Two-Stack Architecture, `cdk.json` Flags & `cdk-nag` Compliance

- **Isolated `infra/` Workspace (`us-east-1` default):** Separate `infra/package.json` (`"app": "npx tsx bin/skilling.ts"`, **exact-pinned** `"aws-cdk"` CLI version + caret `"aws-cdk-lib"` / `"constructs"` / `"cdk-nag"`, committed `cdk.context.json`). Deploying in `us-east-1` co-locates CloudFront ACM/WAF and AWS Budgets in one region with zero cross-region export complexity.
- **Stack Ownership & Replacement Guards:**
  - **`SkillingStatefulStack` (`terminationProtection: true`):** Aurora DSQL Cluster (`AWS_OWNED_KMS_KEY`, `deletionProtectionEnabled: true`, `RETAIN`), Cognito User Pool + PKCE Client + Managed Login v2 Domain + `CfnManagedLoginBranding` (`deletionProtection: true`, `RETAIN`), `SkillingSpaBucket` (Vite `dist/` only), `SkillingBackupBucket` (private backups only, `RETAIN`), optional AWS Backup plan, and 3 tagged `CfnApplicationInferenceProfile` resources. Never hardcode physical names; lock logical IDs via `Template.fromStack` tests.
  - **`SkillingAppStack` (`terminationProtection: true`):** 30-day `/aws/lambda/skilling-*` `LogGroup`s, `SkillingApiLambda` + Function URL (`RESPONSE_STREAM`, `AWS_IAM`), `SkillingCircuitBreakerFn`, `SkillingBackupExportFn` + EventBridge Scheduler, CloudFront Distribution (3 behaviors + `SpaRewriteFunction` + custom `ResponseHeadersPolicy` + OAC), optional WAFv2 / Route 53 + ACM, 7 CloudWatch Alarms + SNS Topic + `SkillingOpsDashboard`, AWS Budgets, and Cost Anomaly Detection.
- **Canonical `infra/cdk.json` Feature Flags:**
  ```json
  {
    "app": "npx tsx bin/skilling.ts",
    "context": {
      "skilling:region": "us-east-1",
      "skilling:enableWaf": false,
      "skilling:customDomain": null,
      "skilling:hostedZoneId": null,
      "skilling:reservedConcurrency": null,
      "skilling:enableKmsCmk": false,
      "skilling:enableAwsBackup": false,
      "skilling:enableAccessLogs": false,
      "skilling:enableBudgetKillSwitch": true,
      "skilling:monthlyBudgetUsd": 15,
      "skilling:bedrockBudgetUsd": 10,
      "skilling:alertEmail": "owner@example.com",
      "skilling:allowLocalhostAuthCallback": false
    }
  }
  ```
- **Scoped `cdk-nag` (`AwsSolutionsChecks`) Suppressions (`npx cdk synth --strict`):**
  - `AwsSolutions-CFR2` (`enableWaf === false`): Omitted to save `$8.00/mo`; mitigated by 5-layer edge/JWT/rate/concurrency/circuit-breaker controls.
  - `AwsSolutions-CFR4` (`customDomain === null`): CloudFormation rejects `MinimumProtocolVersion` on `CloudFrontDefaultCertificate`; `TLSv1.2_2021` activates automatically when `skilling:customDomain` + ACM cert is set.
  - `AwsSolutions-CFR1`: Personal travel access protected by mandatory Cognito TOTP MFA.
  - `AwsSolutions-CFR3` / `AwsSolutions-S1` (`enableAccessLogs === false`): Static SPA & private backup buckets audited via `/aws/lambda/skilling-*` and CloudTrail management events unless `skilling:enableAccessLogs=true`.
  - `AwsSolutions-SNS2` (`enableKmsCmk === false`): Saves `$1.00/mo` KMS CMK (`cloudwatch.amazonaws.com` cannot publish to `alias/aws/sns`); topic enforces `aws:SecureTransport` (`SNS3`) and carries zero-PII metric state transitions.
  - `AwsSolutions-COG3`: Cognito `Lite` tier (`Plus` required for `AdvancedSecurityMode`); mitigated by `AllowAdminCreateUserOnly`, TOTP MFA (`COG2`), 12-char password policy (`COG1`), PKCE, and 15m tokens.
  - `AwsSolutions-IAM5`: Narrowly scoped to `/aws/lambda/skilling-*:*`, `inference-profile/us.*` + allowlisted `arn:aws:bedrock:*::foundation-model/<family>`, `/skilling/prod/{providers,runtime}/*` + `alias/aws/ssm`, and `SkillingBackupBucket/backups/*`.

---

## 5. Cost Profile, Hidden-Cost Audit & Observability

### 5.1 Hidden Fixed-Cost Traps Eliminated

All baseline services rely on **non-expiring Always Free / `$0`-base allowances** (compatible with both Legacy and post-July 15, 2025 AWS Free Tier accounts; verify via `aws freetier get-account-plan-state`):
1. **AWS WAFv2 omitted by default (`skilling:enableWaf=false`):** Saves **`$8.00/mo`** (`$5` WebACL + `$3` rules).
2. **Zero Customer-Managed KMS Keys (`skilling:enableKmsCmk=false`):** Saves **`$1.00/key/mo`** via `AWS_OWNED_KMS_KEY` (DSQL), `SSE-S3` (S3), `alias/aws/ssm` (SSM), direct `EMAIL` Budget notifications, and TLS-enforced SNS alarm topic.
3. **SSM Standard `SecureString` instead of Secrets Manager:** Saves **`$1.20–$1.60/mo`** (`$0.40/secret/mo`).
4. **VPC-less Lambda:** Saves **`$32.85/mo`** NAT Gateway or **`$29.20/mo`** VPC Interface Endpoints.
5. **CloudWatch Free-Tier Discipline:** `30-day` `Standard` log retention (`5 GB` free; never `"Never expire"`, never `Infrequent Access` which disables Live Tail/metric filters), zero high-cardinality custom EMF metrics (`$0.30/metric`), `0` Composite Alarms (`$0.50/alarm`), `0` Anomaly Band alarms (`3` metrics each), **`8 / 10` free standard-resolution alarm metrics**, and `1 / 3` free dashboards.
6. **CloudTrail Discipline:** Check `aws cloudtrail describe-trails` first; use free 90-day Event History / at most 1 management trail (`$0`), **zero paid Data Events** (audit Bedrock token usage in structured app logs instead).

### 5.2 Itemized Monthly Cost Estimate (`us-east-1`)

| Service / Component | Idle Baseline (`0` Sessions/mo) | Typical Solo Study (`10–20` Sessions, `250–500` Turns/mo) | Pricing Basis & Guardrail |
| :--- | :---: | :---: | :--- |
| **Amazon CloudFront** (`*.cloudfront.net`, `PriceClass_100`) | `$0.00` | `$0.00` | Always Free `1 TB` egress + `10M` HTTP/HTTPS req + `2M` CF Function invokes + `1,000` invalidation paths/mo. |
| **Amazon S3** (`SkillingSpaBucket` + `SkillingBackupBucket`) | `$0.01` | `$0.01` | `~5–150 MB` S3 Standard (`$0.023/GB-mo`); 7d multipart abort + 90d snapshot expiry. |
| **AWS Lambda** (`arm64`, API + Circuit-Breaker + Backup Export) | `$0.00` | `$0.00` | Always Free `1M` req + `400,000 GB-s/mo` (`800,000s` at `512 MB`); VPC-less; no Provisioned Concurrency. |
| **Amazon Aurora DSQL** (Single-Region Multi-AZ) | `$0.00` | `$0.00` | Always Free `100,000 DPUs/mo` + `1 GiB` storage (`AWS_OWNED_KMS_KEY` `$0`; `<5%` free DPUs used). |
| **Amazon Cognito User Pool** (`Lite` + TOTP MFA + Managed Login v2) | `$0.00` | `$0.00` | Always Free `10,000 MAUs/mo` on `Lite`; Software TOTP MFA (`$0` SMS). |
| **AWS SSM Parameter Store** (`Standard` `SecureString` + `alias/aws/ssm`) | `$0.00` | `$0.00` | `$0.00/mo` storage + `$0.00` AWS-managed KMS + 10m warm single-flight cache. |
| **CloudWatch (`30d` Logs, `7` Alarms = `8` Metrics, `1` Dashboard)** | `$0.00` | `$0.00` | Always Free `5 GB` logs, `8 / 10` alarm metrics, `0` Composite Alarms, `1 / 3` dashboards. |
| **AWS Budgets (`2`), Budget Action (`1`), Anomaly Detection & Scheduler** | `$0.00` | `$0.00` | Free monitoring budgets & Anomaly Detection; `1 / 2` free Budget Actions; `30 / 14M` free Scheduler runs. |
| **AWS CloudTrail** (90d Event History / 1st management trail) | `$0.00` | `$0.00` | `$0.00` first management trail copy (Data Events disabled). |
| **LLM Inference** (Bedrock `1h` cache + `flex` tier, or external SSM provider) | `$0.00` | **`$1.69 – $3.89`** | `$0.00` idle. Value tier (DeepSeek V3.2 / Mistral / Haiku + `flex`) ≈ `$1.69/mo` (500 turns); Claude Sonnet 4.6 w/ `1h` cache + `flex` synthesis + Nova Lite/Gemma extraction ≈ `$1.95–$3.89/mo`. |
| **TOTAL MONTHLY AWS BILL** | **`~$0.01 / mo`** | **`~$1.70 – $3.90 / mo`** | **`>99%` of active spend is pay-per-study LLM tokens.** |

*Optional `cdk.json` upgrades:* Custom Domain (`skilling:customDomain` + `skilling:hostedZoneId`: **`+$0.50/mo`** Route 53 zone + `$0` `us-east-1` ACM cert; ensure apex `A` record exists before Cognito custom auth domain), Shared KMS CMK (`skilling:enableKmsCmk: true`: **`+$1.00/mo`**), AWS Backup (`skilling:enableAwsBackup: true`: **`+$0.01–$0.05/mo`**), AWS WAFv2 (`skilling:enableWaf: true`: **`+$8.00/mo`**).

### 5.3 CloudWatch Alarm Inventory (`8 / 10` Free Metrics) & Reliability Posture

All 7 alarms set `TreatMissingData.NOT_BREACHING` and standard (`>= 60s`) resolution:
1. `SkillingApi-ErrorRate`: Math `IF(invocations > 0, errors * 100 / invocations, 0)` (**2** billed metrics) `> 5%`, `60s`, `2 of 3` → SNS.
2. `SkillingApi-Throttles`: `AWS/Lambda` `Throttles` (`Sum`, **1** metric) `>= 1`, `60s`, `2 of 3` → SNS.
3. `SkillingApi-DurationP99`: `AWS/Lambda` `Duration` (`p99`, **1** metric) `> 45,000 ms`, `60s`, `2 of 3` → SNS.
4. `SkillingBedrock-Throttles`: `AWS/Bedrock` `InvocationThrottles` (`Sum`, **1** metric) `>= 2`, `60s`, `2 of 3` → SNS.
5. `SkillingBedrock-ServerErrors`: `AWS/Bedrock` `InvocationServerErrors` (`Sum`, **1** metric) `>= 2`, `60s`, `2 of 3` → SNS.
6. `SkillingBedrock-TokenSpike`: `AWS/Bedrock` `OutputTokenCount` (`Sum`, **1** metric) `> 50,000` in `300s`, `1 of 1` → SNS + `SkillingCircuitBreakerFn`.
7. `SkillingApi-InvokeSpike`: `AWS/Lambda` `Invocations` (`Sum`, **1** metric) `> 300` in `300s`, `1 of 1` → SNS + `SkillingCircuitBreakerFn`.

Emit single-line redacted JSON logs (`requestId`, `route`, `status`, `latencyMs`, `provider`, `model`, `inputTokens`, `outputTokens`, `cacheReadInputTokens`, `cacheWriteInputTokens`, `dsqlOccRetries`—never headers, cookies, raw transcripts, or secrets) and surface cache hit ratios on `SkillingOpsDashboard`. Multi-AZ outages achieve **RPO `0` / RTO `~0 min`** automatically; accidental deletes or regional outages achieve **RPO `<= 24h` / RTO `< 2 min` local SQLite (`< 30 min` cloud)** via `SkillingBackupBucket` snapshots.

---

## 6. Unified Configuration, Codebase Map & Phased Implementation

### 6.1 Canonical Runtime Environment Variables (`SkillingApiLambda` vs Local Dev)

| Variable | Cloud (`SkillingAppStack`) | Local (`npm run dev`) | Purpose |
| :--- | :--- | :--- | :--- |
| `SKILLING_CLOUD_MODE` | `"true"` | `"false"` (unset) | Disables `staticDir`, enforces keyless `app_settings`, SSM secrets, and `openaiBaseUrl` allowlist |
| `SKILLING_AUTH_MODE` | `"cognito"` | `"none"` (unset) | Enables `<5ms` `aws-jwt-verify` Access Token guard on `/api/*` (except `/api/health`) |
| `COGNITO_USER_POOL_ID` / `COGNITO_CLIENT_ID` | Stack refs | Unset | Cognito JWKS issuer & audience validation (`VITE_AUTH_MODE`, `VITE_COGNITO_*` on SPA build) |
| `ALLOWED_COGNITO_SUB` | Optional owner `sub` | Unset | Optional single-principal pin returning `403` to any other Cognito `sub` |
| `SKILLING_DB_DRIVER` | `"dsql"` | `"sqlite"` (default) | Selects `DsqlDataStore` (`pg.Pool` + `DsqlSigner`) vs `SqliteDataStore` (`better-sqlite3`) |
| `DSQL_CLUSTER_ENDPOINT` / `DSQL_DB_USER` | `<id>.dsql.<region>.on.aws` / `"skilling_app"` | Unset | Aurora DSQL endpoint & runtime role (`"skilling_backup"` in `SkillingBackupExportFn`, `"admin"` in migrate CLI) |
| `LLM_PROVIDER` | `"bedrock"` | `"gemini"` | Default provider when `app_settings.llm_provider` is unset |
| `BEDROCK_PROFILE_{SOCRATIC,SYNTHESIS,EXTRACTION}_ARN` | `attrInferenceProfileArn` (`application-inference-profile/<id>`) | Optional | Tagged Bedrock Application Inference Profiles per workload |
| `SSM_PROVIDER_PATH_PREFIX` / `SSM_CACHE_TTL_MS` | `"/skilling/prod/providers"` / `"600000"` | Unset | 10-minute single-flight SSM `SecureString` cache |
| `SSM_CIRCUIT_BREAKER_PARAM` | `"/skilling/prod/runtime/circuit-open"` | Unset | 30-second cached CloudWatch spend kill-switch flag |
| `OPENAI_ALLOWED_HOSTS` / `LLM_FALLBACK_*` | `""` / optional | Unset / optional | Extra operator-approved HTTPS OpenAI hosts and default failover target |

### 6.2 Required Codebase & Infrastructure Adaptations

| Path | Planned Change |
| :--- | :--- |
| [`package.json`](file:///home/jcampbell/Public/skilling/package.json) | Add `pg`, `@types/pg`, `aws-jwt-verify`, `@aws-sdk/dsql-signer`, `@aws-sdk/client-bedrock-runtime`, `@aws-sdk/client-ssm` (pinned to matching `@aws-sdk/*` minor range), and `"db:migrate:dsql"` / `"db:export"` / `"db:import-snapshot"` scripts. |
| [`src/shared/contracts.ts`](file:///home/jcampbell/Public/skilling/src/shared/contracts.ts) | Add `"bedrock"` to `LLMProviderIdSchema` & `DEFAULT_MODELS_BY_PROVIDER`; add `"ssm" \| "iam"` to `ProviderKeyStatusSchema`; add `cloudMode`, `keys.bedrock`, `allowedOpenaiBaseUrls`, `fallbackProvider`, and `fallbackModel` to `PublicSettingsSchema`. |
| `src/server/lambda.ts` *(new)* & [`src/server/app.ts`](file:///home/jcampbell/Public/skilling/src/server/app.ts) & [`src/server/index.ts`](file:///home/jcampbell/Public/skilling/src/server/index.ts) & [`src/server/httpUtils.ts`](file:///home/jcampbell/Public/skilling/src/server/httpUtils.ts) | Extract async `createAppHandler`; add `awslambda.streamifyResponse` Function URL v2.0 bridge (`event.requestContext.http.method`, `event.cookies`, hop-by-hop header strip, close abort); add `aws-jwt-verify` guard, per-`sub` token bucket, max-2 SSE mutex, `64 KB`/`256 KB` `req.destroy()` cap, `15s` SSE `: keepalive` heartbeat, `0`-query `/api/health`, and `net.setDefaultAutoSelectFamilyAttemptTimeout(500)`. |
| `src/server/db/{types,dsqlPool,dsqlTransaction,dsqlMigrations}.ts` *(new)*, [`connection.ts`](file:///home/jcampbell/Public/skilling/src/server/db/connection.ts), [`migrations.ts`](file:///home/jcampbell/Public/skilling/src/server/db/migrations.ts), [`overviewRepo.ts`](file:///home/jcampbell/Public/skilling/src/server/db/overviewRepo.ts), `src/server/kb/searchTokenizer.ts` *(new)* | Implement async `DataStore` (`SqliteDataStore` dynamic `better-sqlite3` import + `DsqlDataStore` `pg.Pool` `max: 4`, `maxLifetimeSeconds: 3000`, 15m `DsqlSigner`, `COUNT(*)::int`, `DOUBLE PRECISION`, `withDsqlTransaction` `40001` retries, chunked leaf-to-root deletes, `kb_search_tokens` B-tree search, 1-DDL-per-tx runner + `sys.wait_for_job` + `pg_index.indisvalid` + `ensureAppRuntimeRoles`, and JSON snapshot import/export). |
| `src/server/settings/{ssmSecretsCache,urlAllowlist}.ts` *(new)* & [`settingsRepo.ts`](file:///home/jcampbell/Public/skilling/src/server/settings/settingsRepo.ts) | Async settings resolution; block DB `apiKeys` writes & 4-char key hints in cloud mode; 10m single-flight SSM secret cache + 30s `assertSpendCircuitClosed`; strict HTTPS `validateCloudOpenAIBaseUrl`. |
| `src/server/llm/providers/bedrockProvider.ts` *(new)*, [`llmService.ts`](file:///home/jcampbell/Public/skilling/src/server/llm/llmService.ts), & existing provider adapters | `Converse`/`ConverseStream` with explicit `maxTokens` (`1024/2048/3072/8`), `~2,450`-token cumulative `tools + system[0]` static prefix before `1h` `cachePoint`, prefill-free JSON, Zod tool validation, memoized `flex`→`default` fallback, zero-byte-emitted cross-provider failover, and warm SDK client pooling. |
| [`src/client/api/client.ts`](file:///home/jcampbell/Public/skilling/src/client/api/client.ts), [`SettingsPage.tsx`](file:///home/jcampbell/Public/skilling/src/client/pages/SettingsPage.tsx), [`AppShellFrame.tsx`](file:///home/jcampbell/Public/skilling/src/client/shell/AppShellFrame.tsx), & `/auth/callback` route | Cognito PKCE login (`cookieStorage`), proactive `<120s` token refresh, `Authorization: Bearer` + Web Crypto `x-amz-content-sha256` on REST & `fetch` SSE, 2-step `/oauth2/revoke` + `/logout`, and Astryx-compliant cloud settings UI. |
| `infra/` & `.github/workflows/{ci,deploy}.yml` *(new)* | `SkillingStatefulStack` + `SkillingAppStack`, `infra/cloudfront/spaRewrite.js`, `cdk-nag` `AwsSolutionsChecks`, stack assertion tests, and GitHub Actions OIDC CI/CD. |

### 6.3 Phased Implementation & Verification Plan

#### Phase 1 — Async Dual `DataStore` & Hybrid LLM Backend (`src/server/`, `src/shared/`)
1. Implement `DataStore` (`SqliteDataStore` + `DsqlDataStore`), `dsqlMigrations.ts`, `dsqlPool.ts`, `dsqlTransaction.ts`, `searchTokenizer.ts`, and portable snapshot export/import while keeping all existing SQLite tests green (`npm test`) and adding unit tests for DSQL DDL linting, `kb_search_tokens`, and `40001` OCC retries.
2. Implement `ssmSecretsCache.ts`, `urlAllowlist.ts`, `bedrockProvider.ts`, warm SDK pooling on external providers, per-task routing + `~2,450`-token `1h` `cachePoint` prefix + zero-byte-emitted failover in `llmService.ts`, `jwtVerifier.ts`, rate/SSE/body guards in `app.ts`/`httpUtils.ts`, and `lambda.ts`.
3. Run `uvx iam-policy-autopilot@latest generate-policies` against `bedrockProvider.ts`, `ssmSecretsCache.ts`, and `dsqlPool.ts` to verify 1:1 alignment with `SkillingApiLambdaRole`.

#### Phase 2 — Frontend Cognito PKCE, Web Crypto Signing & Astryx Cloud UX (`src/client/`)
1. Wire Cognito PKCE (`cookieStorage`), `/auth/callback`, proactive `<120s` refresh, `Authorization: Bearer` + Web Crypto `x-amz-content-sha256` in `client.ts` (including `fetch` SSE streaming), 2-step sign-out in `AppShellFrame.tsx`, and Astryx cloud settings controls in `SettingsPage.tsx`.
2. Verify `npm run typecheck && npm test && npm run build && npm run doctor` (`npx --no-install astryx doctor --built dist` must pass with zero violations per [`AGENTS.md`](file:///home/jcampbell/Public/skilling/AGENTS.md)).

#### Phase 3 — AWS CDK Infrastructure & CI/CD Workflows (`infra/`, `.github/workflows/`)
1. Scaffold `infra/` (`SkillingStatefulStack` + `SkillingAppStack` in `us-east-1`), attach `AwsSolutionsChecks`, write `Template.fromStack` tests (verifying logical IDs and dual Function URL permissions `InvokeFunctionUrl` + `InvokeFunction`), and verify `cd infra && npm test && npx cdk synth --strict`.
2. Complete pre-deploy checks (`aws freetier get-account-plan-state`, `aws service-quotas get-service-quota --service-code lambda --quota-code L-B99A9384`, `aws bedrock list-inference-profiles --region us-east-1`, Anthropic `PutUseCaseForModelAccess`, `cdk bootstrap`), and configure `.github/workflows/ci.yml` + `deploy.yml` (`concurrency: { group: production-deploy, cancel-in-progress: false }`, blocking PRs on unexpected stateful replacements and blocking deploys unless `npm run doctor` + `cdk synth --strict` succeed).

#### Phase 4 — Ordered Production Rollout & Post-Deploy Smoke Verification
1. Deploy stacks via OIDC (`npx cdk deploy SkillingStatefulStack SkillingAppStack --strict --require-approval never`—never `--hotswap` or `--express`), run `npm run db:migrate:dsql`, create the owner Cognito user (`admin-create-user`), optionally populate `/skilling/prod/providers/*/api-key` in SSM, sync `dist/assets/` (`immutable`) then `dist/index.html` (`no-cache`) to `SkillingSpaBucket`, and invalidate `/index.html`.
2. **Smoke & Drift Verification:**
   - Assert `GET https://<cf-domain>/api/health` → `200` (`0` DSQL queries), unauthenticated `GET /api/overview` → `401`, and direct hit to `https://<url-id>.lambda-url.us-east-1.on.aws/api/health` → `403` at AWS IAM edge.
   - Sign in with TOTP MFA, run a 2+ turn Socratic SSE session verifying `x-amz-content-sha256` OAC acceptance and `cacheReadInputTokens > 0` on turn 2+ in CloudWatch Logs, close the session to verify `flex`-tier extraction, trigger `SkillingBackupExportFn` to confirm `.json.gz` lands in `SkillingBackupBucket` (and is unreachable via CloudFront), and schedule weekly `npx cdk drift SkillingStatefulStack SkillingAppStack --fail`.
