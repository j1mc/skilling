import { z } from "zod";
import {
  KbConceptBodySchema,
  KbEntryStatusSchema,
  KbEntrySubtypeSchema,
  KbEntryTypeSchema,
  KbGlossaryBodySchema,
  KbLinkRelationSchema,
  KbReferenceBodySchema,
  KbReferenceSubtypeSchema,
  KbSuggestionStatusSchema,
  KbTaskBodySchema,
  KbTaskSubtypeSchema,
} from "./kbSchemas.js";

export * from "./kbSchemas.js";

export const LLMProviderIdSchema = z.enum([
  "bedrock",
  "openrouter",
  "gemini",
  "anthropic",
  "openai_compatible",
]);
export type LLMProviderId = z.infer<typeof LLMProviderIdSchema>;

export const RetentionPresetSchema = z.enum(["standard", "strict", "rapid"]);
export type RetentionPreset = z.infer<typeof RetentionPresetSchema>;

export const ColorModeSchema = z.enum(["system", "light", "dark"]);
export type ColorMode = z.infer<typeof ColorModeSchema>;

export const ASTRYX_THEME_SLUGS = [
  "neutral",
  "stone",
  "gothic",
  "matcha",
  "y2k",
  "butter",
  "chocolate",
] as const;
export const AstryxThemeSlugSchema = z.enum(ASTRYX_THEME_SLUGS);
export type AstryxThemeSlug = z.infer<typeof AstryxThemeSlugSchema>;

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

export const OPENROUTER_BASE_URL = "https://openrouter.ai/api/v1";

export const DEFAULT_MODELS_BY_PROVIDER: Record<LLMProviderId, string> = {
  bedrock: "us.anthropic.claude-sonnet-4-6",
  openrouter: "anthropic/claude-sonnet-4.6",
  gemini: "gemini-2.5-pro",
  anthropic: "claude-sonnet-4-5",
  openai_compatible: "gpt-4.1",
};

/**
 * Default Bedrock model for end-of-session flashcard extraction when no
 * per-task override is set. Extraction writes corrected answers from the
 * model's own knowledge, so it uses the same Sonnet tier as the tutor.
 */
export const DEFAULT_BEDROCK_EXTRACTION_MODEL =
  "us.anthropic.claude-sonnet-4-6";

export const DEFAULT_OPENAI_BASE_URL = "https://api.openai.com/v1";

export const ModelOptionDtoSchema = z.object({
  id: z.string(),
  label: z.string(),
  description: z.string().optional(),
  recommended: z.boolean().optional(),
  contextLength: z.number().int().positive().optional(),
  isFree: z.boolean().optional(),
});
export type ModelOptionDto = z.infer<typeof ModelOptionDtoSchema>;

export const ProviderModelsResponseSchema = z.object({
  provider: LLMProviderIdSchema,
  source: z.enum(["live", "curated"]),
  models: z.array(ModelOptionDtoSchema),
  warning: z.string().nullable().optional(),
});
export type ProviderModelsResponse = z.infer<typeof ProviderModelsResponseSchema>;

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
  autoCommitCards: z.boolean().default(false),
  themeSlug: AstryxThemeSlugSchema,
  colorMode: ColorModeSchema,
  keys: z.object({
    bedrock: ProviderKeyStatusSchema,
    openrouter: ProviderKeyStatusSchema,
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
  autoCommitCards: z.boolean().optional(),
  themeSlug: AstryxThemeSlugSchema.optional(),
  colorMode: ColorModeSchema.optional(),
  apiKeys: z
    .object({
      openrouter: z.string().nullable().optional(),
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
  tutorPhase: TutorPhaseSchema.optional(),
});
export type CreateTopicInput = z.input<typeof CreateTopicInputSchema>;

export const UpdateTopicInputSchema = z.object({
  title: z.string().trim().min(1).max(200).optional(),
  description: z.string().trim().max(2000).optional(),
  targetLevel: z.union([z.literal(4), z.literal(5)]).optional(),
  tutorPhase: TutorPhaseSchema.optional(),
  currentSubskillId: z.string().min(1).nullable().optional(),
  difficultyBias: z.number().int().min(-3).max(3).optional(),
});
export type UpdateTopicInput = z.infer<typeof UpdateTopicInputSchema>;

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
  ownedKbEntryCount: z.number().default(0),
  updatedAt: z.string(),
});
export type TopicSummary = z.infer<typeof TopicSummarySchema>;

export const TopicDtoSchema = z.object({
  id: z.string(),
  slug: z.string(),
  title: z.string(),
  description: z.string(),
  targetLevel: z.union([z.literal(4), z.literal(5)]),
  tutorPhase: TutorPhaseSchema,
  currentSubskillId: z.string().nullable(),
  difficultyBias: z.number(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type TopicDto = z.infer<typeof TopicDtoSchema>;

export const SubskillDtoSchema = z.object({
  id: z.string(),
  topicId: z.string(),
  parentSubskillId: z.string().nullable(),
  sortOrder: z.number(),
  title: z.string(),
  level: z.number(),
  independentChecks: z.number(),
  unpromptedRecallPassed: z.boolean(),
  kbStatus: SubskillKbStatusSchema,
  updatedAt: z.string(),
});
export type SubskillDto = z.infer<typeof SubskillDtoSchema>;

export const MisconceptionDtoSchema = z.object({
  id: z.string(),
  topicId: z.string(),
  subskillId: z.string(),
  sessionId: z.string(),
  description: z.string(),
  resolved: z.boolean(),
  createdAt: z.string(),
  resolvedAt: z.string().nullable(),
});
export type MisconceptionDto = z.infer<typeof MisconceptionDtoSchema>;

export const SessionDtoSchema = z.object({
  id: z.string(),
  topicId: z.string(),
  status: SessionStatusSchema,
  focusSubskillId: z.string().nullable(),
  lastExtractedMessageId: z.string().nullable(),
  summaryMarkdown: z.string().nullable(),
  startedAt: z.string(),
  closedAt: z.string().nullable(),
});
export type SessionDto = z.infer<typeof SessionDtoSchema>;

export const MessageDtoSchema = z.object({
  id: z.string(),
  sessionId: z.string(),
  seq: z.number(),
  role: z.enum(["user", "assistant", "system"]),
  content: z.string(),
  subskillId: z.string().nullable(),
  tutorPhase: TutorPhaseSchema.nullable(),
  metadataJson: z.string().nullable(),
  createdAt: z.string(),
});
export type MessageDto = z.infer<typeof MessageDtoSchema>;

export const TopicDetailSchema = z.object({
  topic: TopicDtoSchema,
  subskills: z.array(SubskillDtoSchema),
  misconceptions: z.array(MisconceptionDtoSchema),
  sessions: z.array(SessionDtoSchema),
  activeSession: SessionDtoSchema.nullable(),
  messages: z.array(MessageDtoSchema),
  kbEntryCount: z.number().default(0),
  ownedKbEntryCount: z.number().default(0),
  pendingKbSuggestionCount: z.number().default(0),
});
export type TopicDetail = z.infer<typeof TopicDetailSchema>;

export const LearnIntakeInputSchema = z.object({
  prompt: z.string().trim().min(1, "Enter a learning goal or question").max(4000),
  targetLevel: z.union([z.literal(4), z.literal(5)]).optional().default(4),
  forceCourse: z.boolean().optional().default(false),
});
export type LearnIntakeInput = z.input<typeof LearnIntakeInputSchema>;

export const LearnIntakeResultSchema = z.object({
  mode: z.enum(["quick_answer", "topic_created"]),
  answerMarkdown: z.string().optional(),
  suggestedTitle: z.string().optional(),
  topic: TopicSummarySchema.optional(),
  session: SessionDtoSchema.optional(),
  initialUserPrompt: z.string().optional(),
});
export type LearnIntakeResult = z.infer<typeof LearnIntakeResultSchema>;

export const WorkspaceOverviewSchema = z.object({
  topicsCount: z.number(),
  activeTopicsCount: z.number(),
  masteredTopicsCount: z.number(),
  dueCardsCount: z.number(),
  readyCohortsCount: z.number(),
  kbEntriesCount: z.number(),
  pendingKbSuggestionsCount: z.number().default(0),
  recentTopics: z.array(TopicSummarySchema),
  llmConfigured: z.boolean(),
  activeProvider: LLMProviderIdSchema,
  activeModel: z.string(),
});
export type WorkspaceOverview = z.infer<typeof WorkspaceOverviewSchema>;

export const IntervalPreviewSchema = z.object({
  label: z.string(),
  scheduledDays: z.number(),
  graduatesCohort: z.boolean(),
});
export type IntervalPreview = z.infer<typeof IntervalPreviewSchema>;

export const FlashcardDtoSchema = z.object({
  id: z.string(),
  topicId: z.string(),
  topicTitle: z.string(),
  topicSlug: z.string(),
  subskillId: z.string(),
  subskillTitle: z.string(),
  subskillLevel: z.number(),
  subskillKbStatus: SubskillKbStatusSchema,
  sourceSessionId: z.string(),
  cardType: CardTypeSchema,
  front: z.string(),
  back: z.string(),
  status: CardStatusSchema,
  fsrsState: FsrsStateSchema,
  dueAt: z.string(),
  stability: z.number(),
  difficulty: z.number(),
  elapsedDays: z.number(),
  scheduledDays: z.number(),
  reps: z.number(),
  lapses: z.number(),
  consecutiveCorrect: z.number(),
  lastReviewAt: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
  meetsThreshold: z.boolean(),
  intervalPreviews: z
    .object({
      "1": IntervalPreviewSchema,
      "2": IntervalPreviewSchema,
      "3": IntervalPreviewSchema,
      "4": IntervalPreviewSchema,
    })
    .optional(),
});
export type FlashcardDto = z.infer<typeof FlashcardDtoSchema>;

export const CloseSessionInputSchema = z.object({
  autoCommit: z.boolean().optional(),
});
export type CloseSessionInput = z.infer<typeof CloseSessionInputSchema>;

export const CloseSessionResultSchema = z.object({
  session: SessionDtoSchema,
  draftCards: z.array(FlashcardDtoSchema),
  committedCards: z.array(FlashcardDtoSchema),
  summary: z.object({
    turnsAnalyzed: z.number(),
    subskillCount: z.number(),
    openMisconceptionsCount: z.number(),
    skippedEarlyExit: z.boolean(),
    kbSuggestionsCreated: z.number().optional(),
  }),
  autoCommitted: z.boolean(),
});
export type CloseSessionResult = z.infer<typeof CloseSessionResultSchema>;

export const CommitSessionCardsInputSchema = z.object({
  cards: z.array(
    z.object({
      id: z.string().min(1).optional(),
      subskillId: z.string().min(1),
      cardType: CardTypeSchema,
      front: z.string().trim().min(1, "Card front is required").max(8000),
      back: z.string().trim().min(1, "Card back is required").max(16000),
    })
  ),
});
export type CommitSessionCardsInput = z.infer<typeof CommitSessionCardsInputSchema>;

export const CreateManualCardInputSchema = z.object({
  topicId: z.string().min(1),
  subskillId: z.string().min(1),
  cardType: CardTypeSchema,
  front: z.string().trim().min(1, "Card front is required").max(8000),
  back: z.string().trim().min(1, "Card back is required").max(16000),
  status: z.enum(["active", "draft"]).optional().default("active"),
});
export type CreateManualCardInput = z.input<typeof CreateManualCardInputSchema>;

export const UpdateCardInputSchema = z.object({
  subskillId: z.string().min(1).optional(),
  cardType: CardTypeSchema.optional(),
  front: z.string().trim().min(1).max(8000).optional(),
  back: z.string().trim().min(1).max(16000).optional(),
  status: CardStatusSchema.optional(),
});
export type UpdateCardInput = z.infer<typeof UpdateCardInputSchema>;

export const ReviewCardInputSchema = z.object({
  rating: z.union([z.literal(1), z.literal(2), z.literal(3), z.literal(4)]),
  elapsedMs: z.number().int().min(0).max(3_600_000).optional(),
});
export type ReviewCardInput = z.infer<typeof ReviewCardInputSchema>;

export const CohortSummarySchema = z.object({
  topicId: z.string(),
  topicTitle: z.string(),
  topicSlug: z.string(),
  subskillId: z.string(),
  subskillTitle: z.string(),
  sortOrder: z.number(),
  level: z.number(),
  targetLevel: z.number(),
  kbStatus: SubskillKbStatusSchema,
  totalActiveCards: z.number(),
  passedCards: z.number(),
  turnCount: z.number(),
  canSynthesizeNow: z.boolean(),
  kbEntryCount: z.number().default(0),
  pendingSuggestionCount: z.number().default(0),
});
export type CohortSummary = z.infer<typeof CohortSummarySchema>;

export const ReviewCardResultSchema = z.object({
  card: FlashcardDtoSchema,
  cohort: CohortSummarySchema.nullable(),
  cohortReadyForKb: z.boolean().default(false),
});
export type ReviewCardResult = z.infer<typeof ReviewCardResultSchema>;

export const KbEntryBodyDtoSchema = z.union([
  KbTaskBodySchema,
  KbConceptBodySchema,
  KbReferenceBodySchema,
  KbGlossaryBodySchema,
]);

export const KbEntrySubskillRefSchema = z.object({
  id: z.string(),
  title: z.string(),
});

export const KbEntrySummaryDtoSchema = z.object({
  id: z.string(),
  topicId: z.string().nullable(),
  topicSlug: z.string().nullable(),
  topicTitle: z.string().nullable(),
  entryType: KbEntryTypeSchema,
  subtype: KbEntrySubtypeSchema.nullable(),
  slug: z.string(),
  title: z.string(),
  shortDescription: z.string(),
  appliesTo: z.array(z.string()),
  status: KbEntryStatusSchema,
  confidence: z.number(),
  userEdited: z.boolean(),
  subskills: z.array(KbEntrySubskillRefSchema),
  updatedAt: z.string(),
});
export type KbEntrySummaryDto = z.infer<typeof KbEntrySummaryDtoSchema>;

const KbEntryDetailBaseSchema = KbEntrySummaryDtoSchema.omit({
  entryType: true,
  subtype: true,
}).extend({
  sourceSessionIds: z.array(z.string()),
  sourceCardIds: z.array(z.string()),
  lastSynthesizedAt: z.string().nullable(),
  createdAt: z.string(),
});

export const KbEntryDetailDtoSchema = z.discriminatedUnion("entryType", [
  KbEntryDetailBaseSchema.extend({
    entryType: z.literal("task"),
    subtype: KbTaskSubtypeSchema.nullable(),
    body: KbTaskBodySchema,
  }),
  KbEntryDetailBaseSchema.extend({
    entryType: z.literal("concept"),
    subtype: z.null(),
    body: KbConceptBodySchema,
  }),
  KbEntryDetailBaseSchema.extend({
    entryType: z.literal("reference"),
    subtype: KbReferenceSubtypeSchema.nullable(),
    body: KbReferenceBodySchema,
  }),
  KbEntryDetailBaseSchema.extend({
    entryType: z.literal("glossary"),
    subtype: z.null(),
    body: KbGlossaryBodySchema,
  }),
]);
export type KbEntryDetailDto = z.infer<typeof KbEntryDetailDtoSchema>;

export const KbRelatedLinkDtoSchema = z.object({
  relation: KbLinkRelationSchema,
  direction: z.enum(["outgoing", "incoming"]),
  entry: KbEntrySummaryDtoSchema,
});
export type KbRelatedLinkDto = z.infer<typeof KbRelatedLinkDtoSchema>;

export const KbEntryPageResponseSchema = z.object({
  entry: KbEntryDetailDtoSchema,
  relatedLinks: z.array(KbRelatedLinkDtoSchema),
  usedInTopics: z.array(
    z.object({
      id: z.string(),
      slug: z.string(),
      title: z.string(),
    })
  ),
});
export type KbEntryPageResponse = z.infer<typeof KbEntryPageResponseSchema>;

export const KbSuggestionDtoSchema = z.object({
  id: z.string(),
  topicId: z.string(),
  subskillId: z.string().nullable(),
  subskillTitle: z.string().nullable(),
  entryType: KbEntryTypeSchema,
  subtype: KbEntrySubtypeSchema.nullable(),
  targetEntryId: z.string().nullable(),
  proposedTitle: z.string(),
  rationale: z.string(),
  status: KbSuggestionStatusSchema,
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type KbSuggestionDto = z.infer<typeof KbSuggestionDtoSchema>;

export const KbSearchHitDtoSchema = z.object({
  entryId: z.string(),
  entryType: KbEntryTypeSchema,
  subtype: KbEntrySubtypeSchema.nullable(),
  slug: z.string(),
  title: z.string(),
  shortDescription: z.string(),
  topicSlug: z.string().nullable(),
  topicTitle: z.string().nullable(),
  snippet: z.string(),
  score: z.number(),
});
export type KbSearchHitDto = z.infer<typeof KbSearchHitDtoSchema>;

export const KbGlossaryItemDtoSchema = z.object({
  id: z.string(),
  slug: z.string(),
  term: z.string(),
  aliases: z.array(z.string()),
  definition: z.string(),
  shortDescription: z.string(),
});
export type KbGlossaryItemDto = z.infer<typeof KbGlossaryItemDtoSchema>;

export const KbCatalogResponseSchema = z.object({
  entries: z.array(KbEntrySummaryDtoSchema),
  countsByType: z.object({
    all: z.number(),
    task: z.number(),
    concept: z.number(),
    reference: z.number(),
    glossary: z.number(),
  }),
  topics: z.array(
    z.object({
      id: z.string(),
      slug: z.string(),
      title: z.string(),
      entryCount: z.number(),
      pendingSuggestionCount: z.number(),
      subskillCount: z.number(),
    })
  ),
  hits: z.array(KbSearchHitDtoSchema),
  query: z.string(),
});
export type KbCatalogResponse = z.infer<typeof KbCatalogResponseSchema>;

export const KbTopicHubResponseSchema = z.object({
  topic: TopicDtoSchema,
  subskills: z.array(
    z.object({
      subskill: SubskillDtoSchema,
      entries: z.array(KbEntrySummaryDtoSchema),
      suggestions: z.array(KbSuggestionDtoSchema),
      coverage: z.object({
        hasConcept: z.boolean(),
        hasTask: z.boolean(),
        referenceCount: z.number(),
        glossaryCount: z.number(),
      }),
    })
  ),
  entries: z.array(KbEntrySummaryDtoSchema),
  suggestions: z.array(KbSuggestionDtoSchema),
});
export type KbTopicHubResponse = z.infer<typeof KbTopicHubResponseSchema>;

export const PlanKbInputSchema = z.object({
  topicId: z.string().min(1),
  subskillId: z.string().min(1).nullable().optional(),
});
export type PlanKbInput = z.infer<typeof PlanKbInputSchema>;

export const GenerateKbEntryInputSchema = z.union([
  z.object({
    suggestionId: z.string().min(1),
  }),
  z.object({
    entryType: KbEntryTypeSchema,
    subtype: KbEntrySubtypeSchema.nullable().optional(),
    title: z.string().trim().min(1, "Title is required").max(200),
    topicId: z.string().min(1).nullable().optional(),
    subskillIds: z.array(z.string().min(1)).optional(),
    targetEntryId: z.string().min(1).nullable().optional(),
    focusPrompt: z.string().trim().max(2000).optional(),
  }),
]);
export type GenerateKbEntryInput = z.infer<typeof GenerateKbEntryInputSchema>;
