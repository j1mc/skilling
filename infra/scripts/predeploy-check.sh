#!/usr/bin/env bash
set -euo pipefail

export AWS_PAGER=""
REGION="${AWS_REGION:-${AWS_DEFAULT_REGION:-us-east-1}}"

echo "=== Skilling AWS Pre-Deploy Check ($REGION) ==="

if ! IDENTITY_JSON="$(aws sts get-caller-identity --output json 2>&1)"; then
  echo "ERROR: AWS credentials are unavailable or expired."
  echo "$IDENTITY_JSON"
  echo "Run 'aws login' (or configure OIDC/env credentials) and retry."
  exit 1
fi

ACCOUNT_ID="$(printf '%s' "$IDENTITY_JSON" | node -e "const d=JSON.parse(require('fs').readFileSync(0,'utf8')); console.log(d.Account);")"
ARN="$(printf '%s' "$IDENTITY_JSON" | node -e "const d=JSON.parse(require('fs').readFileSync(0,'utf8')); console.log(d.Arn);")"
echo "Account: $ACCOUNT_ID"
echo "Caller:  $ARN"
echo

echo "--- 1. AWS Free Tier Plan State ---"
if ! aws freetier get-account-plan-state --output json 2>&1; then
  echo "(Note: get-account-plan-state unavailable on this partition/principal; verify in Billing Console.)"
fi
echo

echo "--- 2. Lambda Regional Concurrency Quota (L-B99A9384) ---"
QUOTA_JSON="$(aws service-quotas get-service-quota --service-code lambda --quota-code L-B99A9384 --region "$REGION" --output json 2>/dev/null || true)"
if [[ -n "$QUOTA_JSON" ]]; then
  QUOTA_VAL="$(printf '%s' "$QUOTA_JSON" | node -e "const d=JSON.parse(require('fs').readFileSync(0,'utf8')); console.log(d.Quota?.Value ?? 'unknown');")"
  echo "Lambda ConcurrentExecutions quota: $QUOTA_VAL"
  if node -e "process.exit(Number('$QUOTA_VAL') <= 100 ? 0 : 1)"; then
    echo "ACTION REQUIRED: Quota <= 100. Keep skilling:reservedConcurrency=null until requesting a free quota increase (e.g. 200)."
  else
    echo "OK: Quota > 100. You may optionally set -c skilling:reservedConcurrency=5."
  fi
else
  echo "WARN: Could not read Lambda quota L-B99A9384."
fi
echo

echo "--- 3. Amazon Bedrock Cross-Region Inference Profiles ---"
PROFILES_JSON="$(aws bedrock list-inference-profiles --region "$REGION" --output json 2>/dev/null || true)"
if [[ -n "$PROFILES_JSON" ]]; then
  for PROFILE_ID in "us.anthropic.claude-sonnet-4-6" "us.amazon.nova-lite-v1:0"; do
    FOUND="$(printf '%s' "$PROFILES_JSON" | node -e "const d=JSON.parse(require('fs').readFileSync(0,'utf8')); const ok=(d.inferenceProfileSummaries||[]).some(p=>p.inferenceProfileId==='$PROFILE_ID'); console.log(ok ? 'FOUND' : 'MISSING');")"
    echo "  $PROFILE_ID: $FOUND"
  done
else
  echo "WARN: Could not list Bedrock inference profiles in $REGION."
fi
echo

echo "--- 4. Anthropic Model Access Use-Case Submission ---"
if ! aws bedrock get-use-case-for-model-access --region "$REGION" --output json 2>&1; then
  echo "WARN: Anthropic use-case form may not be submitted yet in $REGION (submit once in Bedrock Console -> Model access -> Anthropic or via PutUseCaseForModelAccess)."
fi
echo

echo "--- 5. CloudTrail Existing Trail Audit (avoid paid duplicate trails / Data Events) ---"
if ! aws cloudtrail describe-trails --region "$REGION" --output json 2>&1; then
  echo "WARN: Could not query CloudTrail trails."
fi
echo

echo "--- 6. CDK Bootstrap Status (/cdk-bootstrap/hnb659fds/version) ---"
if BOOTSTRAP_VER="$(aws ssm get-parameter --name /cdk-bootstrap/hnb659fds/version --region "$REGION" --query 'Parameter.Value' --output text 2>/dev/null)"; then
  echo "OK: CDK bootstrap stack present (version $BOOTSTRAP_VER)."
else
  echo "NOT BOOTSTRAPPED: Run 'npx cdk bootstrap aws://$ACCOUNT_ID/$REGION' before first deploy."
fi
