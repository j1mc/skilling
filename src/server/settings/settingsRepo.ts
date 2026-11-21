import type Database from "better-sqlite3";
import {
  AstryxThemeSlugSchema,
  ColorModeSchema,
  DEFAULT_BEDROCK_EXTRACTION_MODEL,
  DEFAULT_MODELS_BY_PROVIDER,
  DEFAULT_OPENAI_BASE_URL,
  LLMProviderIdSchema,
  OPENROUTER_BASE_URL,
  RetentionPresetSchema,
  type AstryxThemeSlug,
  type ColorMode,
  type LLMProviderId,
  type ProviderKeyStatus,
  type PublicSettings,
  type RetentionPreset,
  type TestLLMInput,
  type UpdateSettingsInput,
} from "../../shared/contracts.js";
import type { DataStore } from "../db/types.js";
import { HttpError } from "../httpUtils.js";
import type {
  BedrockProfileArns,
  LLMTaskKind,
  ResolvedLLMConfig,
} from "../llm/types.js";
import {
  getSsmProviderSecrets,
  type SsmProviderSecrets,
} from "./ssmSecretsCache.js";
import {
  getAllowedCloudOpenAIBaseUrls,
  validateCloudOpenAIBaseUrl,
} from "./urlAllowlist.js";

const SETTING_KEYS = {
  llmProvider: "llm_provider",
  llmModel: "llm_model",
  llmModelSocratic: "llm_model_socratic",
  llmModelExtraction: "llm_model_extraction",
  llmModelSynthesis: "llm_model_synthesis",
  fallbackProvider: "llm_fallback_provider",
  fallbackModel: "llm_fallback_model",
  openaiBaseUrl: "openai_base_url",
  retentionPreset: "retention_preset",
  autoCommitCards: "auto_commit_cards",
  themeSlug: "theme_slug",
  colorMode: "color_mode",
  openrouterApiKey: "api_key_openrouter",
  geminiApiKey: "api_key_gemini",
  anthropicApiKey: "api_key_anthropic",
  openaiApiKey: "api_key_openai_compatible",
} as const;

type SettingKey = (typeof SETTING_KEYS)[keyof typeof SETTING_KEYS];

export function isCloudMode(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.SKILLING_CLOUD_MODE === "true";
}

function readRawSettingsMap(db: Database.Database): Map<string, string> {
  const rows = db
    .prepare("SELECT key, value_json FROM app_settings")
    .all() as Array<{ key: string; value_json: string }>;
  const map = new Map<string, string>();
  for (const row of rows) {
    try {
      const parsed = JSON.parse(row.value_json);
      if (typeof parsed === "string") {
        map.set(row.key, parsed);
      }
    } catch {
      // Ignore malformed legacy entries
    }
  }
  return map;
}

function upsertSetting(
  db: Database.Database,
  key: SettingKey,
  value: string
): void {
  db.prepare(
    `
    INSERT INTO app_settings (key, value_json, updated_at)
    VALUES (?, ?, ?)
    ON CONFLICT(key) DO UPDATE SET
      value_json = excluded.value_json,
      updated_at = excluded.updated_at
  `
  ).run(key, JSON.stringify(value), new Date().toISOString());
}

function deleteSetting(db: Database.Database, key: SettingKey): void {
  db.prepare("DELETE FROM app_settings WHERE key = ?").run(key);
}

function maskSecret(
  value: string | undefined,
  source: "db" | "env" | "ssm" | "iam" | "none",
  hideHint = false
): ProviderKeyStatus {
  const trimmed = value?.trim();
  if (!trimmed) {
    return { configured: false, source: "none", hint: null };
  }
  if (hideHint) {
    return { configured: true, source, hint: null };
  }
  if (trimmed.length > 6) {
    return {
      configured: true,
      source,
      hint: `...${trimmed.slice(-4)}`,
    };
  }
  return {
    configured: true,
    source,
    hint: "configured",
  };
}

function resolveLocalSecret(
  map: Map<string, string>,
  dbKey: SettingKey,
  envValue: string | undefined
): { value: string | undefined; status: ProviderKeyStatus } {
  const fromDb = map.get(dbKey)?.trim();
  if (fromDb) {
    return { value: fromDb, status: maskSecret(fromDb, "db") };
  }
  const fromEnv = envValue?.trim();
  if (fromEnv) {
    return { value: fromEnv, status: maskSecret(fromEnv, "env") };
  }
  return {
    value: undefined,
    status: { configured: false, source: "none", hint: null },
  };
}

function resolveCloudSsmSecret(
  ssmValue: string | undefined
): { value: string | undefined; status: ProviderKeyStatus } {
  const trimmed = ssmValue?.trim();
  if (trimmed) {
    return { value: trimmed, status: { configured: true, source: "ssm", hint: null } };
  }
  return { value: undefined, status: { configured: false, source: "none", hint: null } };
}

export function isLocalOpenAICompatibleUrl(
  baseUrl: string,
  env: NodeJS.ProcessEnv = process.env
): boolean {
  if (isCloudMode(env)) {
    return false;
  }
  try {
    const parsed = new URL(baseUrl);
    return (
      parsed.hostname === "localhost" ||
      parsed.hostname === "127.0.0.1" ||
      parsed.hostname === "::1" ||
      parsed.hostname === "[::1]"
    );
  } catch {
    return false;
  }
}

function resolveProvider(
  map: Map<string, string>,
  env: NodeJS.ProcessEnv
): LLMProviderId {
  const dbVal = map.get(SETTING_KEYS.llmProvider);
  const parsedDb = LLMProviderIdSchema.safeParse(dbVal);
  if (parsedDb.success) return parsedDb.data;

  const parsedEnv = LLMProviderIdSchema.safeParse(env.LLM_PROVIDER?.trim());
  if (parsedEnv.success) return parsedEnv.data;

  return isCloudMode(env) ? "bedrock" : "gemini";
}

function resolveModel(
  map: Map<string, string>,
  env: NodeJS.ProcessEnv,
  provider: LLMProviderId
): string {
  const dbVal = map.get(SETTING_KEYS.llmModel)?.trim();
  if (dbVal) return dbVal;

  const envVal = env.LLM_MODEL?.trim();
  if (envVal) return envVal;

  return DEFAULT_MODELS_BY_PROVIDER[provider];
}

function resolveOptionalTaskModel(
  map: Map<string, string>,
  key: SettingKey,
  envVal: string | undefined
): string | null {
  const dbVal = map.get(key)?.trim();
  if (dbVal) return dbVal;
  const trimmedEnv = envVal?.trim();
  return trimmedEnv || null;
}

function resolveFallbackProvider(
  map: Map<string, string>,
  env: NodeJS.ProcessEnv
): LLMProviderId | null {
  const dbVal = map.get(SETTING_KEYS.fallbackProvider);
  const parsedDb = LLMProviderIdSchema.safeParse(dbVal);
  if (parsedDb.success) return parsedDb.data;

  const parsedEnv = LLMProviderIdSchema.safeParse(
    env.LLM_FALLBACK_PROVIDER?.trim()
  );
  return parsedEnv.success ? parsedEnv.data : null;
}

function resolveFallbackModel(
  map: Map<string, string>,
  env: NodeJS.ProcessEnv,
  fallbackProvider: LLMProviderId | null
): string | null {
  if (!fallbackProvider) return null;
  const dbVal = map.get(SETTING_KEYS.fallbackModel)?.trim();
  if (dbVal) return dbVal;
  const envVal = env.LLM_FALLBACK_MODEL?.trim();
  if (envVal) return envVal;
  return DEFAULT_MODELS_BY_PROVIDER[fallbackProvider];
}

function resolveOpenAIBaseUrl(
  map: Map<string, string>,
  env: NodeJS.ProcessEnv,
  ssmSecrets?: SsmProviderSecrets
): string {
  const dbVal = map.get(SETTING_KEYS.openaiBaseUrl)?.trim();
  if (dbVal) return dbVal;

  const ssmVal = ssmSecrets?.openaiBaseUrl?.trim();
  if (ssmVal) return ssmVal;

  const envVal = env.OPENAI_BASE_URL?.trim();
  if (envVal) return envVal;

  return DEFAULT_OPENAI_BASE_URL;
}

function resolveRetentionPreset(map: Map<string, string>): RetentionPreset {
  const parsed = RetentionPresetSchema.safeParse(
    map.get(SETTING_KEYS.retentionPreset)
  );
  return parsed.success ? parsed.data : "standard";
}

function resolveAutoCommitCards(map: Map<string, string>): boolean {
  return map.get(SETTING_KEYS.autoCommitCards) === "true";
}

function resolveColorMode(map: Map<string, string>): ColorMode {
  const parsed = ColorModeSchema.safeParse(map.get(SETTING_KEYS.colorMode));
  return parsed.success ? parsed.data : "system";
}

function resolveThemeSlug(map: Map<string, string>): AstryxThemeSlug {
  const parsed = AstryxThemeSlugSchema.safeParse(
    map.get(SETTING_KEYS.themeSlug)?.trim()
  );
  return parsed.success ? parsed.data : "neutral";
}

function buildPublicSettingsFromMap(
  map: Map<string, string>,
  env: NodeJS.ProcessEnv,
  ssmSecrets?: SsmProviderSecrets
): PublicSettings {
  const cloudMode = isCloudMode(env);
  const llmProvider = resolveProvider(map, env);
  const llmModel = resolveModel(map, env, llmProvider);
  const llmModelSocratic = resolveOptionalTaskModel(
    map,
    SETTING_KEYS.llmModelSocratic,
    env.LLM_MODEL_SOCRATIC
  );
  const llmModelExtraction = resolveOptionalTaskModel(
    map,
    SETTING_KEYS.llmModelExtraction,
    env.LLM_MODEL_EXTRACTION
  );
  const llmModelSynthesis = resolveOptionalTaskModel(
    map,
    SETTING_KEYS.llmModelSynthesis,
    env.LLM_MODEL_SYNTHESIS
  );
  const fallbackProvider = resolveFallbackProvider(map, env);
  const fallbackModel = resolveFallbackModel(map, env, fallbackProvider);
  const openaiBaseUrl = resolveOpenAIBaseUrl(map, env, ssmSecrets);

  const allowedOpenaiBaseUrls = cloudMode
    ? getAllowedCloudOpenAIBaseUrls({
        ssmBaseUrl: ssmSecrets?.openaiBaseUrl,
        extraAllowedEnv: env.OPENAI_ALLOWED_HOSTS,
      })
    : [];

  const bedrockStatus: ProviderKeyStatus = cloudMode
    ? { configured: true, source: "iam", hint: null }
    : Boolean(env.AWS_REGION || env.AWS_ACCESS_KEY_ID || env.AWS_PROFILE)
      ? { configured: true, source: "iam", hint: null }
      : { configured: false, source: "none", hint: null };

  const openrouter = cloudMode
    ? resolveCloudSsmSecret(ssmSecrets?.openrouterApiKey)
    : resolveLocalSecret(
        map,
        SETTING_KEYS.openrouterApiKey,
        env.OPENROUTER_API_KEY
      );

  const gemini = cloudMode
    ? resolveCloudSsmSecret(ssmSecrets?.geminiApiKey)
    : resolveLocalSecret(map, SETTING_KEYS.geminiApiKey, env.GEMINI_API_KEY);

  const anthropic = cloudMode
    ? resolveCloudSsmSecret(ssmSecrets?.anthropicApiKey)
    : resolveLocalSecret(
        map,
        SETTING_KEYS.anthropicApiKey,
        env.ANTHROPIC_API_KEY
      );

  const openaiCompatible = cloudMode
    ? resolveCloudSsmSecret(ssmSecrets?.openaiApiKey)
    : resolveLocalSecret(map, SETTING_KEYS.openaiApiKey, env.OPENAI_API_KEY);

  return {
    cloudMode,
    llmProvider,
    llmModel,
    llmModelSocratic,
    llmModelExtraction,
    llmModelSynthesis,
    fallbackProvider,
    fallbackModel,
    openaiBaseUrl,
    allowedOpenaiBaseUrls,
    retentionPreset: resolveRetentionPreset(map),
    autoCommitCards: resolveAutoCommitCards(map),
    themeSlug: resolveThemeSlug(map),
    colorMode: resolveColorMode(map),
    keys: {
      bedrock: bedrockStatus,
      openrouter: openrouter.status,
      gemini: gemini.status,
      anthropic: anthropic.status,
      openaiCompatible: openaiCompatible.status,
    },
  };
}

function hasAnyApiKeyField(
  apiKeys: UpdateSettingsInput["apiKeys"]
): boolean {
  if (!apiKeys) return false;
  return (
    apiKeys.openrouter !== undefined ||
    apiKeys.gemini !== undefined ||
    apiKeys.anthropic !== undefined ||
    apiKeys.openaiCompatible !== undefined
  );
}

function buildSettingsUpdates(
  input: UpdateSettingsInput,
  env: NodeJS.ProcessEnv,
  ssmSecrets?: SsmProviderSecrets
): Array<{ key: SettingKey; value: string | null }> {
  const cloudMode = isCloudMode(env);
  if (cloudMode && hasAnyApiKeyField(input.apiKeys)) {
    throw new HttpError(
      400,
      "CLOUD_SECRETS_READONLY",
      "API keys cannot be stored or modified via the API in cloud mode."
    );
  }

  const updates: Array<{ key: SettingKey; value: string | null }> = [];

  if (input.llmProvider !== undefined) {
    updates.push({ key: SETTING_KEYS.llmProvider, value: input.llmProvider });
  }
  if (input.llmModel !== undefined) {
    updates.push({ key: SETTING_KEYS.llmModel, value: input.llmModel.trim() });
  }

  const optionalStringUpdates: Array<[SettingKey, string | null | undefined]> = [
    [SETTING_KEYS.llmModelSocratic, input.llmModelSocratic],
    [SETTING_KEYS.llmModelExtraction, input.llmModelExtraction],
    [SETTING_KEYS.llmModelSynthesis, input.llmModelSynthesis],
    [SETTING_KEYS.fallbackProvider, input.fallbackProvider],
    [SETTING_KEYS.fallbackModel, input.fallbackModel],
  ];
  for (const [key, raw] of optionalStringUpdates) {
    if (raw === undefined) continue;
    const cleaned = raw?.trim() ?? "";
    updates.push({ key, value: cleaned || null });
  }

  if (input.openaiBaseUrl !== undefined) {
    const cleaned = input.openaiBaseUrl.trim();
    if (!cleaned) {
      updates.push({ key: SETTING_KEYS.openaiBaseUrl, value: null });
    } else if (cloudMode) {
      const normalized = validateCloudOpenAIBaseUrl(cleaned, {
        ssmBaseUrl: ssmSecrets?.openaiBaseUrl,
        extraAllowedEnv: env.OPENAI_ALLOWED_HOSTS,
      });
      updates.push({ key: SETTING_KEYS.openaiBaseUrl, value: normalized });
    } else {
      updates.push({ key: SETTING_KEYS.openaiBaseUrl, value: cleaned });
    }
  }

  if (input.retentionPreset !== undefined) {
    updates.push({
      key: SETTING_KEYS.retentionPreset,
      value: input.retentionPreset,
    });
  }
  if (input.autoCommitCards !== undefined) {
    updates.push({
      key: SETTING_KEYS.autoCommitCards,
      value: input.autoCommitCards ? "true" : "false",
    });
  }
  if (input.themeSlug !== undefined) {
    updates.push({
      key: SETTING_KEYS.themeSlug,
      value: input.themeSlug,
    });
  }
  if (input.colorMode !== undefined) {
    updates.push({ key: SETTING_KEYS.colorMode, value: input.colorMode });
  }

  if (input.apiKeys && !cloudMode) {
    const keyEntries: Array<[SettingKey, string | null | undefined]> = [
      [SETTING_KEYS.openrouterApiKey, input.apiKeys.openrouter],
      [SETTING_KEYS.geminiApiKey, input.apiKeys.gemini],
      [SETTING_KEYS.anthropicApiKey, input.apiKeys.anthropic],
      [SETTING_KEYS.openaiApiKey, input.apiKeys.openaiCompatible],
    ];
    for (const [key, raw] of keyEntries) {
      if (raw === undefined) continue;
      const trimmed = raw?.trim() ?? "";
      if (trimmed) {
        updates.push({ key, value: trimmed });
      } else if (raw === null || raw === "") {
        updates.push({ key, value: null });
      }
    }
  }

  return updates;
}

function resolveBedrockProfileArns(env: NodeJS.ProcessEnv): BedrockProfileArns {
  return {
    socratic: env.BEDROCK_PROFILE_SOCRATIC_ARN?.trim() || undefined,
    synthesis: env.BEDROCK_PROFILE_SYNTHESIS_ARN?.trim() || undefined,
    extraction: env.BEDROCK_PROFILE_EXTRACTION_ARN?.trim() || undefined,
  };
}

function resolveExternalSecretForProvider(
  provider: LLMProviderId,
  map: Map<string, string>,
  env: NodeJS.ProcessEnv,
  ssmSecrets?: SsmProviderSecrets
): string | undefined {
  const cloudMode = isCloudMode(env);
  if (provider === "bedrock") {
    return undefined;
  }
  if (cloudMode) {
    if (provider === "openrouter") return ssmSecrets?.openrouterApiKey?.trim();
    if (provider === "gemini") return ssmSecrets?.geminiApiKey?.trim();
    if (provider === "anthropic") return ssmSecrets?.anthropicApiKey?.trim();
    return ssmSecrets?.openaiApiKey?.trim();
  }
  if (provider === "openrouter") {
    return resolveLocalSecret(
      map,
      SETTING_KEYS.openrouterApiKey,
      env.OPENROUTER_API_KEY
    ).value;
  }
  if (provider === "gemini") {
    return resolveLocalSecret(map, SETTING_KEYS.geminiApiKey, env.GEMINI_API_KEY)
      .value;
  }
  if (provider === "anthropic") {
    return resolveLocalSecret(
      map,
      SETTING_KEYS.anthropicApiKey,
      env.ANTHROPIC_API_KEY
    ).value;
  }
  return resolveLocalSecret(
    map,
    SETTING_KEYS.openaiApiKey,
    env.OPENAI_API_KEY
  ).value;
}

function buildRuntimeLLMConfigFromMap(
  map: Map<string, string>,
  env: NodeJS.ProcessEnv,
  override?: TestLLMInput,
  task?: LLMTaskKind,
  ssmSecrets?: SsmProviderSecrets
): ResolvedLLMConfig {
  const cloudMode = isCloudMode(env);
  if (cloudMode && override?.apiKey?.trim()) {
    throw new HttpError(
      400,
      "CLOUD_SECRETS_READONLY",
      "Client-supplied API keys cannot be used in cloud mode."
    );
  }

  const provider = override?.provider ?? resolveProvider(map, env);
  const modelSocratic =
    resolveOptionalTaskModel(
      map,
      SETTING_KEYS.llmModelSocratic,
      env.LLM_MODEL_SOCRATIC
    ) ?? undefined;
  const modelExtraction =
    resolveOptionalTaskModel(
      map,
      SETTING_KEYS.llmModelExtraction,
      env.LLM_MODEL_EXTRACTION
    ) ?? undefined;
  const modelSynthesis =
    resolveOptionalTaskModel(
      map,
      SETTING_KEYS.llmModelSynthesis,
      env.LLM_MODEL_SYNTHESIS
    ) ?? undefined;

  const baseModel = resolveModel(map, env, provider);
  let model = override?.model?.trim() || baseModel;
  if (!override?.model?.trim()) {
    if (task === "socratic" && modelSocratic) {
      model = modelSocratic;
    } else if (task === "extraction") {
      if (modelExtraction) {
        model = modelExtraction;
      } else if (provider === "bedrock") {
        model =
          env.BEDROCK_PROFILE_EXTRACTION_TARGET_MODEL?.trim() ||
          DEFAULT_BEDROCK_EXTRACTION_MODEL;
      }
    } else if (task === "synthesis" && modelSynthesis) {
      model = modelSynthesis;
    }
  }

  const allowlistOpts = {
    ssmBaseUrl: ssmSecrets?.openaiBaseUrl,
    extraAllowedEnv: env.OPENAI_ALLOWED_HOSTS,
  };
  const allowedOpenaiBaseUrls = cloudMode
    ? getAllowedCloudOpenAIBaseUrls(allowlistOpts)
    : [];

  let baseUrl = override?.baseUrl?.trim()
    ? override.baseUrl.trim()
    : provider === "openrouter"
      ? OPENROUTER_BASE_URL
      : resolveOpenAIBaseUrl(map, env, ssmSecrets);
  if (
    cloudMode &&
    (provider === "openai_compatible" ||
      provider === "openrouter" ||
      Boolean(override?.baseUrl?.trim()))
  ) {
    baseUrl = validateCloudOpenAIBaseUrl(baseUrl, allowlistOpts);
  }

  const apiKey =
    override?.apiKey?.trim() ||
    resolveExternalSecretForProvider(provider, map, env, ssmSecrets);

  const bedrockConfigured =
    cloudMode ||
    Boolean(
      env.AWS_REGION || env.AWS_ACCESS_KEY_ID || env.AWS_PROFILE
    );

  const fallbackProvider = !override
    ? resolveFallbackProvider(map, env)
    : null;
  let fallbackConfig: ResolvedLLMConfig | undefined;
  if (fallbackProvider) {
    const fbModel =
      resolveFallbackModel(map, env, fallbackProvider) ??
      DEFAULT_MODELS_BY_PROVIDER[fallbackProvider];
    let fbBaseUrl =
      fallbackProvider === "openrouter"
        ? OPENROUTER_BASE_URL
        : resolveOpenAIBaseUrl(map, env, ssmSecrets);
    if (
      cloudMode &&
      (fallbackProvider === "openai_compatible" ||
        fallbackProvider === "openrouter")
    ) {
      fbBaseUrl = validateCloudOpenAIBaseUrl(fbBaseUrl, allowlistOpts);
    }
    const fbApiKey = resolveExternalSecretForProvider(
      fallbackProvider,
      map,
      env,
      ssmSecrets
    );
    fallbackConfig = {
      provider: fallbackProvider,
      model: fbModel,
      baseUrl: fbBaseUrl,
      apiKey: fbApiKey || undefined,
      cloudMode,
      bedrockConfigured,
      allowedOpenaiBaseUrls,
      bedrockProfileArns: resolveBedrockProfileArns(env),
    };
  }

  return {
    provider,
    model,
    baseUrl,
    apiKey: apiKey || undefined,
    cloudMode,
    bedrockConfigured,
    allowedOpenaiBaseUrls,
    modelSocratic,
    modelExtraction,
    modelSynthesis,
    fallbackConfig,
    bedrockProfileArns: resolveBedrockProfileArns(env),
  };
}

export function getPublicSettings(
  db: Database.Database,
  env: NodeJS.ProcessEnv = process.env
): PublicSettings {
  const map = readRawSettingsMap(db);
  return buildPublicSettingsFromMap(map, env);
}

export function updateSettings(
  db: Database.Database,
  input: UpdateSettingsInput,
  env: NodeJS.ProcessEnv = process.env
): PublicSettings {
  const updates = buildSettingsUpdates(input, env);
  const tx = db.transaction(() => {
    for (const item of updates) {
      if (item.value === null) {
        deleteSetting(db, item.key);
      } else {
        upsertSetting(db, item.key, item.value);
      }
    }
  });

  tx();
  return getPublicSettings(db, env);
}

export function resolveRuntimeLLMConfig(
  db: Database.Database,
  env: NodeJS.ProcessEnv = process.env,
  override?: TestLLMInput,
  task?: LLMTaskKind
): ResolvedLLMConfig {
  const map = readRawSettingsMap(db);
  return buildRuntimeLLMConfigFromMap(map, env, override, task);
}

export async function getPublicSettingsAsync(
  store: DataStore,
  env: NodeJS.ProcessEnv = process.env
): Promise<PublicSettings> {
  const map = await store.getSettingsMap();
  const ssmSecrets = isCloudMode(env)
    ? await getSsmProviderSecrets(env)
    : undefined;
  return buildPublicSettingsFromMap(map, env, ssmSecrets);
}

export async function updateSettingsAsync(
  store: DataStore,
  input: UpdateSettingsInput,
  env: NodeJS.ProcessEnv = process.env
): Promise<PublicSettings> {
  const ssmSecrets = isCloudMode(env)
    ? await getSsmProviderSecrets(env)
    : undefined;
  const updates = buildSettingsUpdates(input, env, ssmSecrets);
  await store.applySettingsUpdates(updates);
  return getPublicSettingsAsync(store, env);
}

export async function resolveRuntimeLLMConfigAsync(
  store: DataStore,
  env: NodeJS.ProcessEnv = process.env,
  override?: TestLLMInput,
  task?: LLMTaskKind
): Promise<ResolvedLLMConfig> {
  const [map, ssmSecrets] = await Promise.all([
    store.getSettingsMap(),
    isCloudMode(env) ? getSsmProviderSecrets(env) : Promise.resolve(undefined),
  ]);
  return buildRuntimeLLMConfigFromMap(map, env, override, task, ssmSecrets);
}

export function isProviderConfigured(config: ResolvedLLMConfig): boolean {
  if (config.provider === "bedrock") {
    return config.cloudMode === true || config.bedrockConfigured === true;
  }
  if (config.apiKey && config.apiKey.trim().length > 0) {
    return true;
  }
  if (
    config.provider === "openai_compatible" &&
    !config.cloudMode &&
    isLocalOpenAICompatibleUrl(config.baseUrl)
  ) {
    return true;
  }
  return false;
}
