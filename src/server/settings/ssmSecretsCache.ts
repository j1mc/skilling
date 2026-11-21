import {
  GetParameterCommand,
  GetParametersByPathCommand,
  SSMClient,
} from "@aws-sdk/client-ssm";
import { NodeHttpHandler } from "@smithy/node-http-handler";
import { HttpError } from "../httpUtils.js";

export interface SsmProviderSecrets {
  openrouterApiKey?: string;
  geminiApiKey?: string;
  anthropicApiKey?: string;
  openaiApiKey?: string;
  openaiBaseUrl?: string;
}

export interface SsmClientLike {
  send(command: unknown): Promise<unknown>;
}

const DEFAULT_PROVIDER_PREFIX = "/skilling/prod/providers";
const DEFAULT_PROVIDER_CACHE_TTL_MS = 600_000;
const DEFAULT_CIRCUIT_PARAM = "/skilling/prod/runtime/circuit-open";
const CIRCUIT_CACHE_TTL_MS = 30_000;

let defaultSsmClient: SsmClientLike | null = null;
let overrideSsmClient: SsmClientLike | null = null;

interface CacheEntry<T> {
  value: T;
  expiresAt: number;
}

let providerSecretsCache: {
  key: string;
  entry: CacheEntry<SsmProviderSecrets> | null;
  inFlight: Promise<SsmProviderSecrets> | null;
} | null = null;

let circuitOpenCache: {
  key: string;
  entry: CacheEntry<boolean> | null;
  inFlight: Promise<boolean> | null;
} | null = null;

function resolveRegion(env: NodeJS.ProcessEnv): string {
  return (
    env.AWS_REGION?.trim() ??
    env.AWS_DEFAULT_REGION?.trim() ??
    "us-east-1"
  );
}

function getSsmClient(env: NodeJS.ProcessEnv): SsmClientLike {
  if (overrideSsmClient) {
    return overrideSsmClient;
  }
  if (!defaultSsmClient) {
    defaultSsmClient = new SSMClient({
      region: resolveRegion(env),
      maxAttempts: 3,
      requestHandler: new NodeHttpHandler({
        httpsAgent: { keepAlive: true },
      }),
    });
  }
  return defaultSsmClient;
}

export function setSsmClientForTests(client: SsmClientLike | null): void {
  overrideSsmClient = client;
  resetSsmCachesForTests();
}

export function resetSsmCachesForTests(): void {
  providerSecretsCache = null;
  circuitOpenCache = null;
}

function normalizePrefix(raw: string | undefined): string {
  const trimmed = raw?.trim() || DEFAULT_PROVIDER_PREFIX;
  return trimmed.endsWith("/") ? trimmed.slice(0, -1) : trimmed;
}

function resolveProviderCacheTtlMs(env: NodeJS.ProcessEnv): number {
  const parsed = Number(env.SSM_CACHE_TTL_MS);
  return Number.isFinite(parsed) && parsed > 0
    ? parsed
    : DEFAULT_PROVIDER_CACHE_TTL_MS;
}

export async function getSsmProviderSecrets(
  env: NodeJS.ProcessEnv = process.env,
  nowMs: number = Date.now()
): Promise<SsmProviderSecrets> {
  const prefix = normalizePrefix(env.SSM_PROVIDER_PATH_PREFIX);
  const ttlMs = resolveProviderCacheTtlMs(env);

  if (
    providerSecretsCache &&
    providerSecretsCache.key === prefix &&
    providerSecretsCache.entry &&
    nowMs < providerSecretsCache.entry.expiresAt
  ) {
    return providerSecretsCache.entry.value;
  }

  if (
    providerSecretsCache &&
    providerSecretsCache.key === prefix &&
    providerSecretsCache.inFlight
  ) {
    return providerSecretsCache.inFlight;
  }

  const client = getSsmClient(env);
  const fetchPromise = (async (): Promise<SsmProviderSecrets> => {
    const secrets: SsmProviderSecrets = {};
    let nextToken: string | undefined;

    do {
      const response = (await client.send(
        new GetParametersByPathCommand({
          Path: prefix,
          Recursive: true,
          WithDecryption: true,
          NextToken: nextToken,
        })
      )) as {
        Parameters?: Array<{ Name?: string; Value?: string }>;
        NextToken?: string;
      };

      for (const param of response.Parameters ?? []) {
        const name = param.Name ?? "";
        const value = param.Value?.trim();
        if (!value) continue;

        const rel = name.startsWith(prefix) ? name.slice(prefix.length) : name;
        if (rel === "/openrouter/api-key") {
          secrets.openrouterApiKey = value;
        } else if (rel === "/gemini/api-key") {
          secrets.geminiApiKey = value;
        } else if (rel === "/anthropic/api-key") {
          secrets.anthropicApiKey = value;
        } else if (rel === "/openai/api-key") {
          secrets.openaiApiKey = value;
        } else if (rel === "/openai/base-url") {
          secrets.openaiBaseUrl = value;
        }
      }

      nextToken = response.NextToken;
    } while (nextToken);

    providerSecretsCache = {
      key: prefix,
      entry: {
        value: secrets,
        expiresAt: nowMs + ttlMs,
      },
      inFlight: null,
    };

    return secrets;
  })();

  providerSecretsCache = {
    key: prefix,
    entry:
      providerSecretsCache?.key === prefix ? providerSecretsCache.entry : null,
    inFlight: fetchPromise,
  };

  try {
    return await fetchPromise;
  } catch (err) {
    if (providerSecretsCache?.inFlight === fetchPromise) {
      providerSecretsCache.inFlight = null;
    }
    throw err;
  }
}

export async function isSpendCircuitOpen(
  env: NodeJS.ProcessEnv = process.env,
  nowMs: number = Date.now()
): Promise<boolean> {
  if (env.SKILLING_CLOUD_MODE !== "true") {
    return false;
  }
  const paramName =
    env.SSM_CIRCUIT_BREAKER_PARAM?.trim() || DEFAULT_CIRCUIT_PARAM;
  if (paramName === "disabled") {
    return false;
  }

  if (
    circuitOpenCache &&
    circuitOpenCache.key === paramName &&
    circuitOpenCache.entry &&
    nowMs < circuitOpenCache.entry.expiresAt
  ) {
    return circuitOpenCache.entry.value;
  }

  if (
    circuitOpenCache &&
    circuitOpenCache.key === paramName &&
    circuitOpenCache.inFlight
  ) {
    return circuitOpenCache.inFlight;
  }

  const client = getSsmClient(env);
  const fetchPromise = (async (): Promise<boolean> => {
    let isOpen = false;
    try {
      const response = (await client.send(
        new GetParameterCommand({
          Name: paramName,
          WithDecryption: false,
        })
      )) as { Parameter?: { Value?: string } };
      isOpen = response.Parameter?.Value?.trim().toLowerCase() === "true";
    } catch (err) {
      const name = err instanceof Error ? err.name : "";
      if (name !== "ParameterNotFound") {
        throw err;
      }
      isOpen = false;
    }

    circuitOpenCache = {
      key: paramName,
      entry: {
        value: isOpen,
        expiresAt: nowMs + CIRCUIT_CACHE_TTL_MS,
      },
      inFlight: null,
    };
    return isOpen;
  })();

  circuitOpenCache = {
    key: paramName,
    entry:
      circuitOpenCache?.key === paramName ? circuitOpenCache.entry : null,
    inFlight: fetchPromise,
  };

  try {
    return await fetchPromise;
  } catch (err) {
    if (circuitOpenCache?.inFlight === fetchPromise) {
      circuitOpenCache.inFlight = null;
    }
    throw err;
  }
}

export async function assertSpendCircuitClosed(
  env: NodeJS.ProcessEnv = process.env,
  nowMs: number = Date.now()
): Promise<void> {
  const open = await isSpendCircuitOpen(env, nowMs);
  if (open) {
    throw new HttpError(
      503,
      "CIRCUIT_OPEN",
      "LLM inference is temporarily paused by the spend circuit breaker."
    );
  }
}
