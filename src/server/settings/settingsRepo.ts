import type Database from "better-sqlite3";
import {
  ColorModeSchema,
  DEFAULT_MODELS_BY_PROVIDER,
  DEFAULT_OPENAI_BASE_URL,
  LLMProviderIdSchema,
  RetentionPresetSchema,
  type ColorMode,
  type LLMProviderId,
  type ProviderKeyStatus,
  type PublicSettings,
  type RetentionPreset,
  type TestLLMInput,
  type UpdateSettingsInput,
} from "../../shared/contracts.js";
import type { ResolvedLLMConfig } from "../llm/types.js";

const SETTING_KEYS = {
  llmProvider: "llm_provider",
  llmModel: "llm_model",
  openaiBaseUrl: "openai_base_url",
  retentionPreset: "retention_preset",
  themeSlug: "theme_slug",
  colorMode: "color_mode",
  geminiApiKey: "api_key_gemini",
  anthropicApiKey: "api_key_anthropic",
  openaiApiKey: "api_key_openai_compatible",
} as const;

type SettingKey = (typeof SETTING_KEYS)[keyof typeof SETTING_KEYS];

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
  source: "db" | "env" | "none"
): ProviderKeyStatus {
  const trimmed = value?.trim();
  if (!trimmed) {
    return { configured: false, source: "none", hint: null };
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

function resolveSecret(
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
  return { value: undefined, status: { configured: false, source: "none", hint: null } };
}

export function isLocalOpenAICompatibleUrl(baseUrl: string): boolean {
  try {
    const parsed = new URL(baseUrl);
    return parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1" || parsed.hostname === "::1";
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

  return "gemini";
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

function resolveOpenAIBaseUrl(
  map: Map<string, string>,
  env: NodeJS.ProcessEnv
): string {
  const dbVal = map.get(SETTING_KEYS.openaiBaseUrl)?.trim();
  if (dbVal) return dbVal;

  const envVal = env.OPENAI_BASE_URL?.trim();
  if (envVal) return envVal;

  return DEFAULT_OPENAI_BASE_URL;
}

function resolveRetentionPreset(map: Map<string, string>): RetentionPreset {
  const parsed = RetentionPresetSchema.safeParse(map.get(SETTING_KEYS.retentionPreset));
  return parsed.success ? parsed.data : "standard";
}

function resolveColorMode(map: Map<string, string>): ColorMode {
  const parsed = ColorModeSchema.safeParse(map.get(SETTING_KEYS.colorMode));
  return parsed.success ? parsed.data : "system";
}

function resolveThemeSlug(map: Map<string, string>): string {
  const val = map.get(SETTING_KEYS.themeSlug)?.trim();
  return val || "neutral";
}

export function getPublicSettings(
  db: Database.Database,
  env: NodeJS.ProcessEnv = process.env
): PublicSettings {
  const map = readRawSettingsMap(db);
  const llmProvider = resolveProvider(map, env);
  const llmModel = resolveModel(map, env, llmProvider);
  const openaiBaseUrl = resolveOpenAIBaseUrl(map, env);

  const gemini = resolveSecret(map, SETTING_KEYS.geminiApiKey, env.GEMINI_API_KEY);
  const anthropic = resolveSecret(map, SETTING_KEYS.anthropicApiKey, env.ANTHROPIC_API_KEY);
  const openaiCompatible = resolveSecret(map, SETTING_KEYS.openaiApiKey, env.OPENAI_API_KEY);

  return {
    llmProvider,
    llmModel,
    openaiBaseUrl,
    retentionPreset: resolveRetentionPreset(map),
    themeSlug: resolveThemeSlug(map),
    colorMode: resolveColorMode(map),
    keys: {
      gemini: gemini.status,
      anthropic: anthropic.status,
      openaiCompatible: openaiCompatible.status,
    },
  };
}

export function updateSettings(
  db: Database.Database,
  input: UpdateSettingsInput,
  env: NodeJS.ProcessEnv = process.env
): PublicSettings {
  const tx = db.transaction(() => {
    if (input.llmProvider !== undefined) {
      upsertSetting(db, SETTING_KEYS.llmProvider, input.llmProvider);
    }
    if (input.llmModel !== undefined) {
      upsertSetting(db, SETTING_KEYS.llmModel, input.llmModel.trim());
    }
    if (input.openaiBaseUrl !== undefined) {
      const cleaned = input.openaiBaseUrl.trim();
      if (cleaned) {
        upsertSetting(db, SETTING_KEYS.openaiBaseUrl, cleaned);
      } else {
        deleteSetting(db, SETTING_KEYS.openaiBaseUrl);
      }
    }
    if (input.retentionPreset !== undefined) {
      upsertSetting(db, SETTING_KEYS.retentionPreset, input.retentionPreset);
    }
    if (input.themeSlug !== undefined) {
      upsertSetting(db, SETTING_KEYS.themeSlug, input.themeSlug.trim());
    }
    if (input.colorMode !== undefined) {
      upsertSetting(db, SETTING_KEYS.colorMode, input.colorMode);
    }
    if (input.apiKeys) {
      if (input.apiKeys.gemini !== undefined) {
        const val = input.apiKeys.gemini?.trim();
        if (val) {
          upsertSetting(db, SETTING_KEYS.geminiApiKey, val);
        } else if (input.apiKeys.gemini === null || input.apiKeys.gemini === "") {
          deleteSetting(db, SETTING_KEYS.geminiApiKey);
        }
      }
      if (input.apiKeys.anthropic !== undefined) {
        const val = input.apiKeys.anthropic?.trim();
        if (val) {
          upsertSetting(db, SETTING_KEYS.anthropicApiKey, val);
        } else if (input.apiKeys.anthropic === null || input.apiKeys.anthropic === "") {
          deleteSetting(db, SETTING_KEYS.anthropicApiKey);
        }
      }
      if (input.apiKeys.openaiCompatible !== undefined) {
        const val = input.apiKeys.openaiCompatible?.trim();
        if (val) {
          upsertSetting(db, SETTING_KEYS.openaiApiKey, val);
        } else if (
          input.apiKeys.openaiCompatible === null ||
          input.apiKeys.openaiCompatible === ""
        ) {
          deleteSetting(db, SETTING_KEYS.openaiApiKey);
        }
      }
    }
  });

  tx();
  return getPublicSettings(db, env);
}

export function resolveRuntimeLLMConfig(
  db: Database.Database,
  env: NodeJS.ProcessEnv = process.env,
  override?: TestLLMInput
): ResolvedLLMConfig {
  const map = readRawSettingsMap(db);
  const provider = override?.provider ?? resolveProvider(map, env);
  const model = override?.model?.trim() || resolveModel(map, env, provider);
  const baseUrl = override?.baseUrl?.trim() || resolveOpenAIBaseUrl(map, env);

  let apiKey = override?.apiKey?.trim();
  if (!apiKey) {
    if (provider === "gemini") {
      apiKey = resolveSecret(map, SETTING_KEYS.geminiApiKey, env.GEMINI_API_KEY).value;
    } else if (provider === "anthropic") {
      apiKey = resolveSecret(map, SETTING_KEYS.anthropicApiKey, env.ANTHROPIC_API_KEY).value;
    } else {
      apiKey = resolveSecret(map, SETTING_KEYS.openaiApiKey, env.OPENAI_API_KEY).value;
    }
  }

  return {
    provider,
    model,
    baseUrl,
    apiKey: apiKey || undefined,
  };
}

export function isProviderConfigured(config: ResolvedLLMConfig): boolean {
  if (config.apiKey && config.apiKey.trim().length > 0) {
    return true;
  }
  if (config.provider === "openai_compatible" && isLocalOpenAICompatibleUrl(config.baseUrl)) {
    return true;
  }
  return false;
}
