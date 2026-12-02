import { createHash } from "node:crypto";
import { formatUrl } from "@aws-sdk/core/util";
import { defaultProvider } from "@aws-sdk/credential-provider-node";
import { Sha256 } from "@smithy/core/checksum";
import { HttpRequest } from "@smithy/core/protocols";
import { SignatureV4 } from "@smithy/signature-v4";
import {
  OPENROUTER_BASE_URL,
  type LLMProviderId,
  type ModelOptionDto,
  type ProviderModelsResponse,
} from "../../shared/contracts.js";
import { isProviderConfigured } from "../settings/settingsRepo.js";
import type { ResolvedLLMConfig } from "./types.js";

const CATALOG_TTL_MS = 600_000;
const FETCH_TIMEOUT_MS = 8_000;

const ALLOWED_BEDROCK_PREFIXES = [
  "amazon.ergo-",
  "anthropic.claude-sonnet-",
  "anthropic.claude-haiku-",
  "amazon.nova-",
  "deepseek.",
  "mistral.",
  "google.gemma-",
];

const BEDROCK_EXCLUDE_RE = /(?:canvas|reel|sonic|embed|moderation)/i;
const OPENROUTER_EXCLUDE_RE =
  /(?:embed|whisper|tts|moderation|dall-e|flux|stable-diffusion)/i;
const OPENAI_EXCLUDE_RE =
  /(?:embedding|embed|whisper|tts|dall-e|moderation|babbage|davinci-002)/i;
const GEMINI_EXCLUDE_RE = /(?:embedding|imagen|veo|aqa|tts)/i;

const CURATED_MODELS: Record<LLMProviderId, ModelOptionDto[]> = {
  bedrock: [
    {
      id: "us.amazon.ergo-1.0",
      label: "Amazon Ergo 1.0",
      description: "Default Socratic, synthesis & extraction · 5m prompt cache",
      recommended: true,
    },
    {
      id: "us.anthropic.claude-sonnet-4-6",
      label: "Claude Sonnet 4.6",
      description: "Socratic & synthesis · 1h prompt cache",
      recommended: true,
    },
    {
      id: "us.anthropic.claude-sonnet-4-5-20250929-v1:0",
      label: "Claude Sonnet 4.5",
      description: "Balanced Socratic dialogue · 1h prompt cache",
      recommended: true,
    },
    {
      id: "us.anthropic.claude-haiku-4-5-20251001-v1:0",
      label: "Claude Haiku 4.5",
      description: "Fast, low-cost interactive turns",
      recommended: true,
    },
    {
      id: "us.amazon.nova-pro-v1:0",
      label: "Amazon Nova Pro",
      description: "General reasoning · 5m prompt cache",
      recommended: true,
    },
    {
      id: "us.amazon.nova-lite-v1:0",
      label: "Amazon Nova Lite",
      description: "Ultra-low cost general & extraction · 5m prompt cache",
      recommended: true,
    },
    {
      id: "us.deepseek.r1-v1:0",
      label: "DeepSeek R1",
      description: "Chain-of-thought reasoning via Bedrock US profile",
      recommended: true,
    },
  ],
  openrouter: [
    {
      id: "anthropic/claude-sonnet-4.6",
      label: "Anthropic: Claude Sonnet 4.6",
      description: "anthropic/claude-sonnet-4.6 · Recommended for Socratic dialogue",
      recommended: true,
    },
    {
      id: "anthropic/claude-sonnet-4.5",
      label: "Anthropic: Claude Sonnet 4.5",
      description: "anthropic/claude-sonnet-4.5 · Strong reasoning & JSON",
      recommended: true,
    },
    {
      id: "anthropic/claude-haiku-4.5",
      label: "Anthropic: Claude Haiku 4.5",
      description: "anthropic/claude-haiku-4.5 · Fast, low-cost turns",
      recommended: true,
    },
    {
      id: "google/gemini-2.5-pro",
      label: "Google: Gemini 2.5 Pro",
      description: "google/gemini-2.5-pro · Deep reasoning & synthesis",
      recommended: true,
    },
    {
      id: "google/gemini-2.5-flash",
      label: "Google: Gemini 2.5 Flash",
      description: "google/gemini-2.5-flash · Fast interactive tutoring",
      recommended: true,
    },
    {
      id: "openai/gpt-4.1",
      label: "OpenAI: GPT-4.1",
      description: "openai/gpt-4.1 · Reliable instruction following",
      recommended: true,
    },
    {
      id: "deepseek/deepseek-chat",
      label: "DeepSeek: DeepSeek Chat",
      description: "deepseek/deepseek-chat · Low-cost general model",
      recommended: true,
    },
    {
      id: "deepseek/deepseek-r1",
      label: "DeepSeek: DeepSeek R1",
      description: "deepseek/deepseek-r1 · Reasoning specialist",
      recommended: true,
    },
  ],
  gemini: [
    {
      id: "gemini-2.5-pro",
      label: "Gemini 2.5 Pro",
      description: "gemini-2.5-pro · Best for Socratic reasoning & synthesis",
      recommended: true,
    },
    {
      id: "gemini-2.5-flash",
      label: "Gemini 2.5 Flash",
      description: "gemini-2.5-flash · Low-latency tutoring",
      recommended: true,
    },
    {
      id: "gemini-2.5-flash-lite",
      label: "Gemini 2.5 Flash-Lite",
      description: "gemini-2.5-flash-lite · Ultra-low cost extraction",
      recommended: true,
    },
  ],
  anthropic: [
    {
      id: "claude-sonnet-4-6",
      label: "Claude Sonnet 4.6",
      description: "claude-sonnet-4-6 · Frontier Socratic & synthesis",
      recommended: true,
    },
    {
      id: "claude-sonnet-4-5",
      label: "Claude Sonnet 4.5",
      description: "claude-sonnet-4-5 · Balanced reasoning",
      recommended: true,
    },
    {
      id: "claude-haiku-4-5",
      label: "Claude Haiku 4.5",
      description: "claude-haiku-4-5 · Fast & cost-effective",
      recommended: true,
    },
    {
      id: "claude-opus-4-6",
      label: "Claude Opus 4.6",
      description: "claude-opus-4-6 · Highest capability reasoning",
      recommended: true,
    },
  ],
  openai_compatible: [
    {
      id: "gpt-4.1",
      label: "GPT-4.1",
      description: "gpt-4.1 · General flagship model",
      recommended: true,
    },
    {
      id: "gpt-4.1-mini",
      label: "GPT-4.1 Mini",
      description: "gpt-4.1-mini · Fast & economical",
      recommended: true,
    },
    {
      id: "o4-mini",
      label: "o4-mini",
      description: "o4-mini · Compact reasoning model",
      recommended: true,
    },
  ],
};

export interface BedrockInferenceProfileSummary {
  inferenceProfileId?: string;
  inferenceProfileName?: string;
  status?: string;
  type?: string;
  models?: Array<{ modelArn?: string }>;
}

export interface ModelCatalogTransport {
  fetchJson?: (
    url: string,
    headers?: Record<string, string>,
    signal?: AbortSignal
  ) => Promise<{ ok: boolean; status: number; data: unknown }>;
  listBedrockInferenceProfiles?: (
    region: string,
    signal?: AbortSignal
  ) => Promise<BedrockInferenceProfileSummary[]>;
}

interface CachedCatalogEntry {
  response: ProviderModelsResponse;
  expiresAt: number;
}

const catalogCache = new Map<string, CachedCatalogEntry>();
let transportOverride: ModelCatalogTransport | null = null;

export function setModelCatalogTransportForTests(
  transport: ModelCatalogTransport | null
): void {
  transportOverride = transport;
  catalogCache.clear();
}

export function resetModelCatalogCacheForTests(): void {
  catalogCache.clear();
}

function resolveRegion(env: NodeJS.ProcessEnv): string {
  return (
    env.AWS_REGION?.trim() ||
    env.AWS_DEFAULT_REGION?.trim() ||
    "us-east-1"
  );
}

async function defaultFetchJson(
  url: string,
  headers?: Record<string, string>,
  signal?: AbortSignal
): Promise<{ ok: boolean; status: number; data: unknown }> {
  const res = await fetch(url, { method: "GET", headers, signal });
  const data: unknown = await res.json().catch(() => null);
  return { ok: res.ok, status: res.status, data };
}

async function defaultListBedrockInferenceProfiles(
  region: string,
  signal?: AbortSignal
): Promise<BedrockInferenceProfileSummary[]> {
  const hostname = `bedrock.${region}.amazonaws.com`;
  const signer = new SignatureV4({
    service: "bedrock",
    region,
    credentials: defaultProvider(),
    sha256: Sha256,
  });

  const all: BedrockInferenceProfileSummary[] = [];
  let nextToken: string | undefined;

  for (let page = 0; page < 5; page += 1) {
    const query: Record<string, string> = { maxResults: "100" };
    if (nextToken) {
      query.nextToken = nextToken;
    }

    const request = new HttpRequest({
      method: "GET",
      protocol: "https:",
      hostname,
      path: "/inference-profiles",
      query,
      headers: { host: hostname },
    });

    const signed = await signer.sign(request);
    const res = await fetch(formatUrl(signed), {
      method: "GET",
      headers: signed.headers,
      signal,
    });
    if (!res.ok) {
      const errBody = await res.text().catch(() => "");
      throw new Error(
        `Bedrock ListInferenceProfiles HTTP ${res.status}${errBody ? `: ${errBody.slice(0, 140)}` : ""}`
      );
    }

    const payload = (await res.json()) as {
      inferenceProfileSummaries?: BedrockInferenceProfileSummary[];
      nextToken?: string;
    };
    if (Array.isArray(payload.inferenceProfileSummaries)) {
      all.push(...payload.inferenceProfileSummaries);
    }
    nextToken = payload.nextToken;
    if (!nextToken) break;
  }

  return all;
}

function getCuratedFallback(
  config: ResolvedLLMConfig,
  warning?: string | null
): ProviderModelsResponse {
  if (config.provider === "openai_compatible") {
    const lowerUrl = config.baseUrl.toLowerCase();
    if (lowerUrl.includes("openrouter.ai")) {
      return {
        provider: config.provider,
        source: "curated",
        models: [...CURATED_MODELS.openrouter],
        warning: warning ?? null,
      };
    }
    if (lowerUrl.includes("deepseek.com")) {
      return {
        provider: config.provider,
        source: "curated",
        models: [
          {
            id: "deepseek-chat",
            label: "DeepSeek Chat",
            description: "deepseek-chat · Fast general model",
            recommended: true,
          },
          {
            id: "deepseek-reasoner",
            label: "DeepSeek Reasoner",
            description: "deepseek-reasoner · Chain-of-thought reasoning",
            recommended: true,
          },
        ],
        warning: warning ?? null,
      };
    }
    if (lowerUrl.includes("localhost") || lowerUrl.includes("127.0.0.1")) {
      return {
        provider: config.provider,
        source: "curated",
        models: [
          {
            id: "llama3.2",
            label: "Llama 3.2 (Local Ollama)",
            description: "llama3.2 · Run `ollama pull llama3.2` locally",
            recommended: true,
          },
          {
            id: "qwen2.5-coder",
            label: "Qwen 2.5 Coder (Local Ollama)",
            description: "qwen2.5-coder · Technical & coding tasks",
            recommended: true,
          },
        ],
        warning: warning ?? null,
      };
    }
  }

  return {
    provider: config.provider,
    source: "curated",
    models: [...CURATED_MODELS[config.provider]],
    warning: warning ?? null,
  };
}

function sortAndDedupeModels(
  models: ModelOptionDto[],
  curatedList: ModelOptionDto[]
): ModelOptionDto[] {
  const curatedOrder = new Map(curatedList.map((m, i) => [m.id, i]));
  const seen = new Map<string, ModelOptionDto>();

  for (const model of models) {
    const existing = seen.get(model.id);
    if (!existing) {
      seen.set(model.id, model);
    }
  }

  return Array.from(seen.values()).sort((a, b) => {
    const aRec = a.recommended ? 0 : 1;
    const bRec = b.recommended ? 0 : 1;
    if (aRec !== bRec) return aRec - bRec;

    const aOrd = curatedOrder.get(a.id);
    const bOrd = curatedOrder.get(b.id);
    if (aOrd !== undefined && bOrd !== undefined) return aOrd - bOrd;
    if (aOrd !== undefined) return -1;
    if (bOrd !== undefined) return 1;

    return a.label.localeCompare(b.label);
  });
}

function formatContextWindow(tokens: number | undefined): string | undefined {
  if (typeof tokens !== "number" || !Number.isFinite(tokens) || tokens <= 0) {
    return undefined;
  }
  if (tokens >= 1_000_000) {
    const millions = tokens / 1_000_000;
    return `${Number.isInteger(millions) ? millions : millions.toFixed(1)}M ctx`;
  }
  if (tokens >= 1_000) {
    return `${Math.round(tokens / 1_000)}k ctx`;
  }
  return `${tokens} ctx`;
}

function formatUsdAmount(amount: number): string {
  if (amount === 0) return "0";
  if (Number.isInteger(amount)) return String(amount);
  if (amount >= 1) return Number(amount.toFixed(2)).toString();
  if (amount >= 0.01) return amount.toFixed(2);
  return Number(amount.toFixed(4)).toString();
}

function formatOpenRouterPricing(pricing: {
  prompt?: string | number;
  completion?: string | number;
}): { text?: string; isFree?: boolean } {
  if (!pricing) return {};
  const prompt = Number(pricing.prompt);
  const completion = Number(pricing.completion);
  if (!Number.isFinite(prompt) || !Number.isFinite(completion)) {
    return {};
  }
  if (prompt === 0 && completion === 0) {
    return { text: "Free", isFree: true };
  }
  if (prompt >= 0 && completion >= 0) {
    const inPerM = formatUsdAmount(prompt * 1_000_000);
    const outPerM = formatUsdAmount(completion * 1_000_000);
    return { text: `$${inPerM}/$${outPerM} per 1M`, isFree: false };
  }
  return {};
}

async function fetchLiveBedrockModels(
  config: ResolvedLLMConfig,
  env: NodeJS.ProcessEnv,
  signal: AbortSignal
): Promise<ProviderModelsResponse> {
  if (!isProviderConfigured(config)) {
    return getCuratedFallback(
      config,
      "AWS Bedrock credentials are not active locally; showing curated US inference profiles."
    );
  }

  const listFn =
    transportOverride?.listBedrockInferenceProfiles ??
    defaultListBedrockInferenceProfiles;
  const summaries = await listFn(resolveRegion(env), signal);

  const curatedById = new Map(CURATED_MODELS.bedrock.map((m) => [m.id, m]));
  const matched: ModelOptionDto[] = [];

  for (const item of summaries) {
    const id = item.inferenceProfileId?.trim();
    if (!id || item.status !== "ACTIVE" || !id.startsWith("us.")) {
      continue;
    }
    if (BEDROCK_EXCLUDE_RE.test(id)) {
      continue;
    }

    const candidates = [
      id.slice(3),
      ...(item.models ?? []).map(
        (m) => m.modelArn?.split("foundation-model/")[1] ?? ""
      ),
    ].filter(Boolean);

    const isAllowed = candidates.some((name) =>
      ALLOWED_BEDROCK_PREFIXES.some((prefix) => name.startsWith(prefix))
    );
    if (!isAllowed) {
      continue;
    }

    const curated = curatedById.get(id);
    const rawName = item.inferenceProfileName?.trim() ?? id;
    const cleanLabel = rawName.replace(/^US\s+/i, "");

    matched.push({
      id,
      label: curated?.label ?? cleanLabel,
      description: curated
        ? `${id} · ${curated.description}`
        : `${id} · US cross-region inference profile`,
      recommended: Boolean(curated?.recommended),
    });
  }

  if (matched.length === 0) {
    return getCuratedFallback(
      config,
      "No matching ACTIVE US Bedrock inference profiles returned; showing curated list."
    );
  }

  return {
    provider: "bedrock",
    source: "live",
    models: sortAndDedupeModels(matched, CURATED_MODELS.bedrock),
    warning: null,
  };
}

async function fetchLiveOpenRouterModels(
  config: ResolvedLLMConfig,
  fetchJson: NonNullable<ModelCatalogTransport["fetchJson"]>,
  signal: AbortSignal
): Promise<ProviderModelsResponse> {
  const headers: Record<string, string> = {};
  if (config.apiKey?.trim()) {
    headers.Authorization = `Bearer ${config.apiKey.trim()}`;
  }

  const res = await fetchJson(`${OPENROUTER_BASE_URL}/models`, headers, signal);
  if (!res.ok) {
    throw new Error(`OpenRouter catalog HTTP ${res.status}`);
  }

  const body = res.data as {
    data?: Array<{
      id?: string;
      name?: string;
      context_length?: number;
      architecture?: {
        modality?: string;
        output_modalities?: string[];
      };
      pricing?: {
        prompt?: string | number;
        completion?: string | number;
      };
    }>;
  };

  const curatedById = new Map(CURATED_MODELS.openrouter.map((m) => [m.id, m]));
  const items: ModelOptionDto[] = [];

  for (const row of body?.data ?? []) {
    const id = row.id?.trim();
    if (!id || OPENROUTER_EXCLUDE_RE.test(id)) {
      continue;
    }

    const outMods = row.architecture?.output_modalities;
    if (Array.isArray(outMods)) {
      if (!outMods.includes("text")) continue;
    } else if (typeof row.architecture?.modality === "string") {
      if (!row.architecture.modality.toLowerCase().endsWith("text")) continue;
    }

    const curated = curatedById.get(id);
    const ctxText = formatContextWindow(row.context_length);
    const priceInfo = row.pricing ? formatOpenRouterPricing(row.pricing) : {};
    const descParts = [id, ctxText, priceInfo.text].filter(Boolean);
    const baseLabel = row.name?.trim() || curated?.label || id;
    const label =
      priceInfo.isFree && !baseLabel.toLowerCase().includes("free")
        ? `${baseLabel} (Free)`
        : baseLabel;

    items.push({
      id,
      label,
      description: descParts.join(" · "),
      recommended: Boolean(curated?.recommended),
      contextLength:
        typeof row.context_length === "number" && row.context_length > 0
          ? Math.round(row.context_length)
          : undefined,
      isFree: priceInfo.isFree,
    });
  }

  return {
    provider: config.provider,
    source: "live",
    models: sortAndDedupeModels(items, CURATED_MODELS.openrouter),
    warning: null,
  };
}

async function fetchLiveGeminiModels(
  config: ResolvedLLMConfig,
  fetchJson: NonNullable<ModelCatalogTransport["fetchJson"]>,
  signal: AbortSignal
): Promise<ProviderModelsResponse> {
  if (!config.apiKey?.trim()) {
    return getCuratedFallback(
      config,
      "Configure a Gemini API key to load live models from Google AI."
    );
  }

  const res = await fetchJson(
    "https://generativelanguage.googleapis.com/v1beta/models?pageSize=100",
    { "x-goog-api-key": config.apiKey.trim() },
    signal
  );
  if (!res.ok) {
    throw new Error(`Gemini models API HTTP ${res.status}`);
  }

  const body = res.data as {
    models?: Array<{
      name?: string;
      displayName?: string;
      inputTokenLimit?: number;
      supportedGenerationMethods?: string[];
    }>;
  };

  const curatedById = new Map(CURATED_MODELS.gemini.map((m) => [m.id, m]));
  const items: ModelOptionDto[] = [];

  for (const row of body?.models ?? []) {
    const id = row.name?.replace(/^models\//, "").trim();
    if (!id || GEMINI_EXCLUDE_RE.test(id)) continue;
    if (
      Array.isArray(row.supportedGenerationMethods) &&
      !row.supportedGenerationMethods.includes("generateContent")
    ) {
      continue;
    }
    const curated = curatedById.get(id);
    const ctxText = formatContextWindow(row.inputTokenLimit);
    items.push({
      id,
      label: row.displayName?.trim() || curated?.label || id,
      description: [id, ctxText].filter(Boolean).join(" · "),
      recommended: Boolean(curated?.recommended),
      contextLength: row.inputTokenLimit,
    });
  }

  return {
    provider: "gemini",
    source: "live",
    models: sortAndDedupeModels(items, CURATED_MODELS.gemini),
    warning: null,
  };
}

async function fetchLiveAnthropicModels(
  config: ResolvedLLMConfig,
  fetchJson: NonNullable<ModelCatalogTransport["fetchJson"]>,
  signal: AbortSignal
): Promise<ProviderModelsResponse> {
  if (!config.apiKey?.trim()) {
    return getCuratedFallback(
      config,
      "Configure an Anthropic API key to load live models."
    );
  }

  const res = await fetchJson(
    "https://api.anthropic.com/v1/models?limit=100",
    {
      "x-api-key": config.apiKey.trim(),
      "anthropic-version": "2023-06-01",
    },
    signal
  );
  if (!res.ok) {
    throw new Error(`Anthropic models API HTTP ${res.status}`);
  }

  const body = res.data as {
    data?: Array<{ id?: string; display_name?: string }>;
  };
  const curatedById = new Map(CURATED_MODELS.anthropic.map((m) => [m.id, m]));
  const items: ModelOptionDto[] = [];

  for (const row of body?.data ?? []) {
    const id = row.id?.trim();
    if (!id) continue;
    const curated = curatedById.get(id);
    items.push({
      id,
      label: row.display_name?.trim() || curated?.label || id,
      description: curated?.description ?? id,
      recommended: Boolean(curated?.recommended),
    });
  }

  return {
    provider: "anthropic",
    source: "live",
    models: sortAndDedupeModels(items, CURATED_MODELS.anthropic),
    warning: null,
  };
}

async function fetchLiveOpenAICompatibleModels(
  config: ResolvedLLMConfig,
  fetchJson: NonNullable<ModelCatalogTransport["fetchJson"]>,
  signal: AbortSignal
): Promise<ProviderModelsResponse> {
  const normalizedBase = config.baseUrl.replace(/\/+$/, "");
  if (normalizedBase.toLowerCase() === OPENROUTER_BASE_URL) {
    return fetchLiveOpenRouterModels(config, fetchJson, signal);
  }

  if (!isProviderConfigured(config)) {
    return getCuratedFallback(
      config,
      "Configure an API key (or select localhost Ollama) to fetch live models from this endpoint."
    );
  }

  const res = await fetchJson(
    `${normalizedBase}/models`,
    { Authorization: `Bearer ${config.apiKey?.trim() || "ollama"}` },
    signal
  );
  if (!res.ok) {
    throw new Error(`OpenAI-compatible /models HTTP ${res.status}`);
  }

  const body = res.data as {
    data?: Array<{ id?: string; owned_by?: string }>;
  };
  const curatedById = new Map(
    CURATED_MODELS.openai_compatible.map((m) => [m.id, m])
  );
  const items: ModelOptionDto[] = [];

  for (const row of body?.data ?? []) {
    const id = row.id?.trim();
    if (!id || OPENAI_EXCLUDE_RE.test(id)) continue;
    const curated = curatedById.get(id);
    items.push({
      id,
      label: curated?.label ?? id,
      description:
        row.owned_by && row.owned_by !== "system"
          ? `${id} · ${row.owned_by}`
          : id,
      recommended: Boolean(curated?.recommended),
    });
  }

  return {
    provider: "openai_compatible",
    source: "live",
    models: sortAndDedupeModels(items, CURATED_MODELS.openai_compatible),
    warning: null,
  };
}

function buildCacheKey(config: ResolvedLLMConfig, env: NodeJS.ProcessEnv): string {
  const keyHash = config.apiKey?.trim()
    ? createHash("sha256").update(config.apiKey.trim()).digest("hex").slice(0, 8)
    : "anon";
  const region = config.provider === "bedrock" ? resolveRegion(env) : "";
  return `${config.provider}|${config.baseUrl}|${region}|${keyHash}|${config.cloudMode ? "c" : "l"}`;
}

export async function listProviderModels(
  config: ResolvedLLMConfig,
  options: { env?: NodeJS.ProcessEnv; refresh?: boolean; nowMs?: number } = {}
): Promise<ProviderModelsResponse> {
  const env = options.env ?? process.env;
  const nowMs = options.nowMs ?? Date.now();
  const cacheKey = buildCacheKey(config, env);

  if (!options.refresh) {
    const cached = catalogCache.get(cacheKey);
    if (cached && nowMs < cached.expiresAt) {
      return cached.response;
    }
  }

  const fetchJson = transportOverride?.fetchJson ?? defaultFetchJson;
  const signal = AbortSignal.timeout(FETCH_TIMEOUT_MS);

  let response: ProviderModelsResponse;
  try {
    if (config.provider === "bedrock") {
      response = await fetchLiveBedrockModels(config, env, signal);
    } else if (config.provider === "openrouter") {
      response = await fetchLiveOpenRouterModels(config, fetchJson, signal);
    } else if (config.provider === "gemini") {
      response = await fetchLiveGeminiModels(config, fetchJson, signal);
    } else if (config.provider === "anthropic") {
      response = await fetchLiveAnthropicModels(config, fetchJson, signal);
    } else {
      response = await fetchLiveOpenAICompatibleModels(config, fetchJson, signal);
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : "Discovery unavailable";
    response = getCuratedFallback(
      config,
      `Live discovery failed (${message}); showing curated models.`
    );
  }

  catalogCache.set(cacheKey, {
    response,
    expiresAt: nowMs + CATALOG_TTL_MS,
  });

  return response;
}
