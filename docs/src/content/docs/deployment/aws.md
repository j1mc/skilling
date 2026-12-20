---
title: AWS Serverless Deployment
description: Deploy Skilling privately to AWS using CDK, Aurora DSQL, Cognito MFA, Lambda streaming, CloudFront OAC, and GitHub OIDC.
---

The `infra/` workspace defines a two-stack AWS CDK v2 deployment that runs Skilling as a single-user serverless application with zero VPC NAT gateways and strict `cdk-nag` (`AwsSolutionsChecks`) enforcement.

## Infrastructure Architecture

| Stack | Key Resources | Source |
| :--- | :--- | :--- |
| `SkillingStatefulStack` | Aurora DSQL cluster (`SkillingDsqlCluster`), Cognito Essentials User Pool (`SkillingUserPool`) with required TOTP MFA & PKCE refresh token rotation, `SkillingSpaBucket`, `SkillingBackupBucket` (`backups/` 90-day lifecycle), and tagged Bedrock inference profiles (`skilling-socratic-v2`, `skilling-synthesis-v2`, `skilling-extraction-v3`) | `infra/lib/statefulStack.ts` |
| `SkillingAppStack` | ARM64 Node 26 `SkillingApiLambda` behind an `AWS_IAM` streaming `FunctionUrl`, `SkillingDistribution` (CloudFront + `SpaRewriteFunction` + S3/Function URL OAC + strict CSP), nightly `SkillingBackupExportFn` (`skilling-nightly-backup`), `SkillingCircuitBreakerFn`, CloudWatch alarms & `SkillingOpsDashboard`, AWS Budgets + `SkillingDenyBedrockPolicy`, and optional GitHub OIDC roles | `infra/lib/appStack.ts` |

## 1. Prerequisites & Pre-Deploy Check

Install both root and `infra/` dependencies, then run `infra/scripts/predeploy-check.sh` against your AWS account:

```bash
npm ci
npm --prefix infra ci
bash infra/scripts/predeploy-check.sh
```

`infra/scripts/predeploy-check.sh` checks:

1. Valid AWS caller identity (`aws sts get-caller-identity`).
2. Free Tier plan state (`aws freetier get-account-plan-state`).
3. Lambda regional concurrency quota (`L-B99A9384`); keep `skilling:reservedConcurrency=null` unless your quota exceeds `100`.
4. Amazon Bedrock cross-region inference profiles (`us.amazon.ergo-1.0` and `us.anthropic.claude-sonnet-4-6`).
5. Anthropic model access use-case form status (`aws bedrock get-use-case-for-model-access`).
6. Existing CloudTrail trails (to avoid paid duplicate trails).
7. CDK bootstrap parameter `/cdk-bootstrap/hnb659fds/version`.

If your account/region is not bootstrapped yet:

```bash
npx cdk bootstrap aws://<ACCOUNT_ID>/<REGION>
```

## 2. Verify Typechecks, Unit Tests & Strict `cdk synth`

```bash
npm --prefix infra run typecheck
npm --prefix infra test
cd infra && npx cdk synth --strict --quiet
```

## 3. CDK Context Parameters (`infra/lib/config.ts`)

Defaults live in `infra/cdk.json` and are parsed in `infra/lib/config.ts`:

| Context Key | Default | Purpose |
| :--- | :--- | :--- |
| `skilling:region` | `us-east-1` | Target AWS region |
| `skilling:alertEmail` | `owner@example.com` | Email for SNS alarms, AWS Budgets, and Cost Anomaly Detection |
| `skilling:githubRepository` | `null` | `owner/repo` to provision `SkillingGitHubDeployRole` and `SkillingGitHubDiffRole` |
| `skilling:githubRepositoryOwnerId` / `skilling:githubRepositoryId` | `null` | Optional immutable numeric GitHub owner & repo IDs for OIDC `sub` claims (`repo:owner@ownerId/repo@repoId:...`, must be set together) |
| `skilling:createGithubOidcProvider` | `false` | Set `true` if `token.actions.githubusercontent.com` OIDC provider does not yet exist in IAM |
| `skilling:customDomain` / `skilling:hostedZoneId` | `null` | Optional Route 53 alias + ACM TLS certificate (must be set together) |
| `skilling:allowedCognitoSub` | `null` | Restrict API access to a single Cognito `sub` UUID |
| `skilling:reservedConcurrency` | `null` | Optional Lambda concurrency cap (only when regional quota > 100) |
| `skilling:originVerifySecret` | `null` | Shared secret sent by CloudFront as `x-origin-verify` to the Lambda Function URL |
| `skilling:openaiAllowedHosts` | `null` | Extra comma-separated HTTPS hosts permitted for `openai_compatible` in cloud mode |
| `skilling:enableWaf` / `skilling:enableKmsCmk` / `skilling:enableAwsBackup` / `skilling:enableAccessLogs` | `false` | Optional cost-bearing security/logging add-ons |
| `skilling:enableBudgetKillSwitch` / `skilling:monthlyBudgetUsd` / `skilling:bedrockBudgetUsd` | `true` / `15` / `10` | Automatic Bedrock IAM deny action at 100% actual monthly Bedrock spend |

## 4. Deploy Stacks & Migrate Aurora DSQL

From `infra/`, deploy both stacks with strict validation:

```bash
npx cdk deploy SkillingStatefulStack SkillingAppStack \
  --strict \
  --require-approval never \
  --outputs-file /tmp/cdk-outputs.json \
  -c skilling:region=us-east-1 \
  -c skilling:alertEmail=you@example.com \
  -c skilling:githubRepository=owner/repo
```

On a brand-new deployment, `.github/workflows/deploy.yml` runs a second targeted deploy of `SkillingStatefulStack` passing `-c skilling:cloudfrontDomain=<CloudFrontDomainName>` and `-c skilling:cloudfrontDistributionId=<CloudFrontDistributionId>` so Cognito callback/logout URLs and the S3 OAC bucket policy bind to the newly created distribution.

Next, run `npm run db:migrate:dsql` (implemented in `src/server/db/migrateDsqlCli.ts`) using IAM admin credentials for the cluster:

```bash
export AWS_REGION=us-east-1
export DSQL_CLUSTER_ENDPOINT="<SkillingStatefulStack.DsqlClusterEndpoint>"
export SKILLING_API_ROLE_ARN="<SkillingAppStack.SkillingApiRoleArn>"
export SKILLING_BACKUP_ROLE_ARN="<SkillingAppStack.SkillingBackupRoleArn>"

npm run db:migrate:dsql
```

`migrateDsqlCli.ts` runs all non-transactional DSQL DDL and `CREATE INDEX ASYNC` migrations, waits on `sys.wait_for_job` / `sys.jobs` and checks `pg_index`, and idempotently grants least-privilege PostgreSQL roles mapped to IAM ARNs:

- `skilling_app`: `SELECT, INSERT, UPDATE, DELETE` on application tables, mapped to `SkillingApiRoleArn`.
- `skilling_backup`: `SELECT`-only access (including `schema_migrations`), mapped to `SkillingBackupRoleArn`.

## 5. Build Cognito SPA & Publish to S3 / CloudFront

Build the React SPA with Cognito PKCE environment variables and verify Astryx compliance, then upload hashed assets (`immutable`) and `index.html` (`no-cache`) before invalidating CloudFront:

```bash
export VITE_AUTH_MODE=cognito
export VITE_COGNITO_DOMAIN="https://<CognitoAuthDomain>"
export VITE_COGNITO_CLIENT_ID="<CognitoClientId>"
export VITE_COGNITO_REDIRECT_URI="<AppUrl>/auth/callback"
export VITE_COGNITO_LOGOUT_URI="<AppUrl>/"
export VITE_COGNITO_SCOPES="openid email"

npm run build
npm run doctor

aws s3 sync dist/assets/ "s3://$SPA_BUCKET/assets/" \
  --cache-control "public, max-age=31536000, immutable"

aws s3 cp dist/index.html "s3://$SPA_BUCKET/index.html" \
  --cache-control "no-cache, no-store, must-revalidate" \
  --content-type "text/html; charset=utf-8"

aws cloudfront create-invalidation \
  --distribution-id "$DIST_ID" \
  --paths "/index.html"
```

## 6. Automated CI/CD via GitHub Actions & OIDC

`.github/workflows/ci.yml` and `.github/workflows/deploy.yml` automate verification, diffing, drift detection, and production deployment:

- **Repository variables (`vars`)**:
  - `AWS_DEPLOY_ROLE_ARN`: `SkillingGitHubDeployRole` ARN (scoped to `environment: production` in OIDC trust policy).
  - `AWS_DIFF_ROLE_ARN`: Read-only `SkillingGitHubDiffRole` ARN used by `.github/workflows/ci.yml` for PR `cdk diff` (blocks unintended stateful replacement without the `allow-stateful-replacement` PR label) and weekly `cdk drift`.
  - `AWS_REGION`, `SKILLING_ALERT_EMAIL`, `SKILLING_CUSTOM_DOMAIN`, `SKILLING_HOSTED_ZONE_ID`, `ALLOWED_COGNITO_SUB`, `SKILLING_RESERVED_CONCURRENCY`, `OPENAI_ALLOWED_HOSTS`.
- **Repository/environment secrets (`secrets`)**:
  - `ORIGIN_VERIFY_SECRET`: Optional shared header secret between CloudFront and the API Lambda Function URL.

### Post-Deploy Smoke Checks

`.github/workflows/deploy.yml` verifies three HTTP invariants after each deployment:

1. `GET $APP_URL/api/health` returns `200`.
2. Unauthenticated `GET $APP_URL/api/overview` returns `401`.
3. Direct `GET ${API_FUNCTION_URL%/}/api/health` (bypassing CloudFront SigV4 OAC) returns `403`.

### Post-Deploy Operator Steps

1. Create your personal Cognito user in `SkillingUserPool` (self-signup is disabled) and enroll TOTP MFA on first login.
2. Confirm SNS and AWS Budgets alert emails sent to `skilling:alertEmail`.
3. If using external providers (OpenRouter, Gemini, Anthropic, OpenAI) instead of Bedrock defaults, add SecureString parameters under `/skilling/prod/providers/*` as documented in [Models, Providers & Credentials](/skilling/guides/models-and-providers/).
4. Review runtime monitoring, nightly `SkillingBackupBucket` exports, and the `/skilling/prod/runtime/circuit-open` kill switch in [Architecture & Operations](/skilling/reference/architecture-and-operations/).
