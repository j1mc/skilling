import type { IConstruct } from "constructs";

export interface SkillingInfraConfig {
  region: string;
  enableWaf: boolean;
  customDomain: string | null;
  hostedZoneId: string | null;
  reservedConcurrency: number | null;
  enableKmsCmk: boolean;
  enableAwsBackup: boolean;
  enableAccessLogs: boolean;
  enableBudgetKillSwitch: boolean;
  monthlyBudgetUsd: number;
  bedrockBudgetUsd: number;
  alertEmail: string;
  allowLocalhostAuthCallback: boolean;
  cloudfrontDomain: string | null;
  cloudfrontDistributionId: string | null;
  bedrockSocraticModel: string;
  bedrockSynthesisModel: string;
  bedrockExtractionModel: string;
  allowedCognitoSub: string | null;
  originVerifySecret: string | null;
  openaiAllowedHosts: string | null;
  githubRepository: string | null;
  createGithubOidcProvider: boolean;
  enableAnomalyDetection: boolean;
}

function readRawContext(scope: IConstruct, key: string): unknown {
  return scope.node.tryGetContext(key);
}

function readBoolean(
  scope: IConstruct,
  key: string,
  defaultValue: boolean
): boolean {
  const raw = readRawContext(scope, key);
  if (raw === undefined || raw === null) return defaultValue;
  if (typeof raw === "boolean") return raw;
  if (typeof raw === "string") {
    const trimmed = raw.trim().toLowerCase();
    if (trimmed === "true") return true;
    if (trimmed === "false") return false;
  }
  throw new Error(`Context "${key}" must be a boolean (received ${String(raw)}).`);
}

function readOptionalString(scope: IConstruct, key: string): string | null {
  const raw = readRawContext(scope, key);
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "string") {
    throw new Error(`Context "${key}" must be a string or null.`);
  }
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function readRequiredString(
  scope: IConstruct,
  key: string,
  defaultValue: string
): string {
  const raw = readRawContext(scope, key);
  if (raw === undefined || raw === null) return defaultValue;
  if (typeof raw !== "string" || !raw.trim()) {
    throw new Error(`Context "${key}" must be a non-empty string.`);
  }
  return raw.trim();
}

function readPositiveNumber(
  scope: IConstruct,
  key: string,
  defaultValue: number
): number {
  const raw = readRawContext(scope, key);
  if (raw === undefined || raw === null) return defaultValue;
  const num = typeof raw === "number" ? raw : Number(raw);
  if (!Number.isFinite(num) || num <= 0) {
    throw new Error(`Context "${key}" must be a positive number.`);
  }
  return num;
}

function readOptionalNonNegativeInt(
  scope: IConstruct,
  key: string
): number | null {
  const raw = readRawContext(scope, key);
  if (raw === undefined || raw === null || raw === "") return null;
  const num = typeof raw === "number" ? raw : Number(raw);
  if (!Number.isInteger(num) || num < 0) {
    throw new Error(`Context "${key}" must be a non-negative integer or null.`);
  }
  return num;
}

export function resolveSkillingConfig(scope: IConstruct): SkillingInfraConfig {
  const region = readRequiredString(scope, "skilling:region", "us-east-1");
  const enableWaf = readBoolean(scope, "skilling:enableWaf", false);
  const customDomain = readOptionalString(scope, "skilling:customDomain");
  const hostedZoneId = readOptionalString(scope, "skilling:hostedZoneId");

  if ((customDomain && !hostedZoneId) || (!customDomain && hostedZoneId)) {
    throw new Error(
      `Both "skilling:customDomain" and "skilling:hostedZoneId" must be set together (or both null).`
    );
  }

  const reservedConcurrency = readOptionalNonNegativeInt(
    scope,
    "skilling:reservedConcurrency"
  );
  const enableKmsCmk = readBoolean(scope, "skilling:enableKmsCmk", false);
  const enableAwsBackup = readBoolean(scope, "skilling:enableAwsBackup", false);
  const enableAccessLogs = readBoolean(scope, "skilling:enableAccessLogs", false);
  const enableBudgetKillSwitch = readBoolean(
    scope,
    "skilling:enableBudgetKillSwitch",
    true
  );
  const monthlyBudgetUsd = readPositiveNumber(
    scope,
    "skilling:monthlyBudgetUsd",
    15
  );
  const bedrockBudgetUsd = readPositiveNumber(
    scope,
    "skilling:bedrockBudgetUsd",
    10
  );
  const alertEmail = readRequiredString(
    scope,
    "skilling:alertEmail",
    "owner@example.com"
  );
  const allowLocalhostAuthCallback = readBoolean(
    scope,
    "skilling:allowLocalhostAuthCallback",
    false
  );

  return {
    region,
    enableWaf,
    customDomain,
    hostedZoneId,
    reservedConcurrency,
    enableKmsCmk,
    enableAwsBackup,
    enableAccessLogs,
    enableBudgetKillSwitch,
    monthlyBudgetUsd,
    bedrockBudgetUsd,
    alertEmail,
    allowLocalhostAuthCallback,
    cloudfrontDomain: readOptionalString(scope, "skilling:cloudfrontDomain"),
    cloudfrontDistributionId: readOptionalString(
      scope,
      "skilling:cloudfrontDistributionId"
    ),
    bedrockSocraticModel: readRequiredString(
      scope,
      "skilling:bedrockSocraticModel",
      "us.anthropic.claude-sonnet-4-6"
    ),
    bedrockSynthesisModel: readRequiredString(
      scope,
      "skilling:bedrockSynthesisModel",
      "us.anthropic.claude-sonnet-4-6"
    ),
    bedrockExtractionModel: readRequiredString(
      scope,
      "skilling:bedrockExtractionModel",
      "us.anthropic.claude-sonnet-4-6"
    ),
    allowedCognitoSub: readOptionalString(scope, "skilling:allowedCognitoSub"),
    originVerifySecret: readOptionalString(scope, "skilling:originVerifySecret"),
    openaiAllowedHosts: readOptionalString(scope, "skilling:openaiAllowedHosts"),
    githubRepository: readOptionalString(scope, "skilling:githubRepository"),
    createGithubOidcProvider: readBoolean(
      scope,
      "skilling:createGithubOidcProvider",
      false
    ),
    enableAnomalyDetection: readBoolean(
      scope,
      "skilling:enableAnomalyDetection",
      true
    ),
  };
}
