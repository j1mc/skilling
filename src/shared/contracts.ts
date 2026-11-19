import { z } from "zod";

export const LLMProviderIdSchema = z.enum([
  "bedrock",
  "gemini",
  "anthropic",
  "openai_compatible",
]);
export type LLMProviderId = z.infer<typeof LLMProviderIdSchema>;

export const RetentionPresetSchema = z.enum(["standard", "strict", "rapid"]);
export type RetentionPreset = z.infer<typeof RetentionPresetSchema>;

export const ColorModeSchema = z.enum(["system", "light", "dark"]);
export type ColorMode = z.infer<typeof ColorModeSchema>;

export const TutorPhaseSchema = z.enum([
  "intent_guard",
  "diagnostic",
  "teaching",
  "final_assessment",
  "completed",
]);
export type TutorPhase = z.infer<typeof TutorPhaseSchema>;

export const SubskillKbStatusSchema = z.enum([
  "locked",
  "ready_to_migrate",
  "migrated",
  "update_pending",
]);
export type SubskillKbStatus = z.infer<typeof SubskillKbStatusSchema>;

export const SessionStatusSchema = z.enum(["active", "paused", "closed"]);
export type SessionStatus = z.infer<typeof SessionStatusSchema>;

export const CardTypeSchema = z.enum([
  "concept",
  "why_reasoning",
  "prediction",
  "misconception_trap",
  "practical",
]);
export type CardType = z.infer<typeof CardTypeSchema>;

export const CardStatusSchema = z.enum([
  "draft",
  "active",
  "suspended",
  "archived",
]);
export type CardStatus = z.infer<typeof CardStatusSchema>;

export const FsrsStateSchema = z.enum([
  "new",
  "learning",
  "review",
  "relearning",
]);
export type FsrsState = z.infer<typeof FsrsStateSchema>;

export const KbRevisionTriggerSchema = z.enum([
  "ai_initial",
  "ai_merge",
  "user_edit",
  "restore",
]);
export type KbRevisionTrigger = z.infer<typeof KbRevisionTriggerSchema>;

export const DEFAULT_MODELS_BY_PROVIDER: Record<LLMProviderId, string> = {
  bedrock: "us.anthropic.claude-sonnet-4-6",
  gemini: "gemini-2.5-pro",
  anthropic: "claude-sonnet-4-5",
  openai_compatible: "gpt-4.1",
};

export const DEFAULT_OPENAI_BASE_URL = "https://api.openai.com/v1";

export const ProviderKeyStatusSchema = z.object({
  configured: z.boolean(),
  source: z.enum(["db", "env", "ssm", "iam", "none"]),
  hint: z.string().nullable(),
});
export type ProviderKeyStatus = z.infer<typeof ProviderKeyStatusSchema>;

export const PublicSettingsSchema = z.object({
  cloudMode: z.boolean(),
  llmProvider: LLMProviderIdSchema,
  llmModel: z.string(),
  llmModelSocratic: z.string().nullable().optional(),
  llmModelExtraction: z.string().nullable().optional(),
  llmModelSynthesis: z.string().nullable().optional(),
  fallbackProvider: LLMProviderIdSchema.nullable(),
  fallbackModel: z.string().nullable(),
  openaiBaseUrl: z.string(),
  allowedOpenaiBaseUrls: z.array(z.string()),
  retentionPreset: RetentionPresetSchema,
  themeSlug: z.string(),
  colorMode: ColorModeSchema,
  keys: z.object({
    bedrock: ProviderKeyStatusSchema,
    gemini: ProviderKeyStatusSchema,
    anthropic: ProviderKeyStatusSchema,
    openaiCompatible: ProviderKeyStatusSchema,
  }),
});
export type PublicSettings = z.infer<typeof PublicSettingsSchema>;

export const UpdateSettingsInputSchema = z.object({
  llmProvider: LLMProviderIdSchema.optional(),
  llmModel: z.string().trim().min(1).max(200).optional(),
  llmModelSocratic: z.string().trim().max(200).nullable().optional(),
  llmModelExtraction: z.string().trim().max(200).nullable().optional(),
  llmModelSynthesis: z.string().trim().max(200).nullable().optional(),
  fallbackProvider: LLMProviderIdSchema.nullable().optional(),
  fallbackModel: z.string().trim().max(200).nullable().optional(),
  openaiBaseUrl: z.string().trim().max(500).optional(),
  retentionPreset: RetentionPresetSchema.optional(),
  themeSlug: z.string().trim().min(1).max(64).optional(),
  colorMode: ColorModeSchema.optional(),
  apiKeys: z
    .object({
      gemini: z.string().nullable().optional(),
      anthropic: z.string().nullable().optional(),
      openaiCompatible: z.string().nullable().optional(),
    })
    .optional(),
});
export type UpdateSettingsInput = z.infer<typeof UpdateSettingsInputSchema>;

export const TestLLMInputSchema = z.object({
  provider: LLMProviderIdSchema.optional(),
  model: z.string().trim().min(1).max(200).optional(),
  baseUrl: z.string().trim().max(500).optional(),
  apiKey: z.string().optional(),
});
export type TestLLMInput = z.infer<typeof TestLLMInputSchema>;

export const TestLLMResultSchema = z.object({
  ok: z.boolean(),
  provider: LLMProviderIdSchema,
  model: z.string(),
  latencyMs: z.number(),
  message: z.string(),
});
export type TestLLMResult = z.infer<typeof TestLLMResultSchema>;

export const CreateTopicInputSchema = z.object({
  title: z.string().trim().min(1, "Topic title is required").max(200),
  description: z.string().trim().max(2000).optional().default(""),
  targetLevel: z.union([z.literal(4), z.literal(5)]).optional().default(4),
});
export type CreateTopicInput = z.input<typeof CreateTopicInputSchema>;

export const TopicSummarySchema = z.object({
  id: z.string(),
  slug: z.string(),
  title: z.string(),
  description: z.string(),
  targetLevel: z.number(),
  tutorPhase: TutorPhaseSchema,
  subskillCount: z.number(),
  masteredSubskillCount: z.number(),
  migratedSubskillCount: z.number(),
  dueCardCount: z.number(),
  updatedAt: z.string(),
});
export type TopicSummary = z.infer<typeof TopicSummarySchema>;

export const WorkspaceOverviewSchema = z.object({
  topicsCount: z.number(),
  activeTopicsCount: z.number(),
  masteredTopicsCount: z.number(),
  dueCardsCount: z.number(),
  readyCohortsCount: z.number(),
  kbArticlesCount: z.number(),
  recentTopics: z.array(TopicSummarySchema),
  llmConfigured: z.boolean(),
  activeProvider: LLMProviderIdSchema,
  activeModel: z.string(),
});
export type WorkspaceOverview = z.infer<typeof WorkspaceOverviewSchema>;
