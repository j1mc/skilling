import { gunzipSync, gzipSync } from "node:zlib";
import { z } from "zod";
import {
  CardStatusSchema,
  CardTypeSchema,
  FsrsStateSchema,
  KbRevisionTriggerSchema,
  SessionStatusSchema,
  SubskillKbStatusSchema,
  TutorPhaseSchema,
} from "../../shared/contracts.js";
import type { SkillingSnapshot } from "./types.js";

export const SnapshotTopicSchema = z.object({
  id: z.string().min(1),
  slug: z.string().min(1),
  title: z.string().min(1),
  description: z.string(),
  targetLevel: z.union([z.literal(4), z.literal(5)]),
  tutorPhase: TutorPhaseSchema,
  currentSubskillId: z.string().nullable(),
  difficultyBias: z.number().int(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

export const SnapshotSubskillSchema = z.object({
  id: z.string().min(1),
  topicId: z.string().min(1),
  parentSubskillId: z.string().nullable(),
  sortOrder: z.number().int(),
  title: z.string().min(1),
  level: z.number().int().min(0).max(5),
  independentChecks: z.number().int().min(0),
  unpromptedRecallPassed: z.boolean(),
  kbStatus: SubskillKbStatusSchema,
  updatedAt: z.string(),
});

export const SnapshotSessionSchema = z.object({
  id: z.string().min(1),
  topicId: z.string().min(1),
  status: SessionStatusSchema,
  focusSubskillId: z.string().nullable(),
  lastExtractedMessageId: z.string().nullable(),
  summaryMarkdown: z.string().nullable(),
  startedAt: z.string(),
  closedAt: z.string().nullable(),
});

export const SnapshotMessageSchema = z.object({
  id: z.string().min(1),
  sessionId: z.string().min(1),
  seq: z.number().int().min(0),
  role: z.enum(["user", "assistant", "system"]),
  content: z.string(),
  subskillId: z.string().nullable(),
  tutorPhase: TutorPhaseSchema.nullable(),
  metadataJson: z.string().nullable(),
  createdAt: z.string(),
});

export const SnapshotMisconceptionSchema = z.object({
  id: z.string().min(1),
  topicId: z.string().min(1),
  subskillId: z.string().min(1),
  sessionId: z.string().min(1),
  description: z.string(),
  resolved: z.boolean(),
  createdAt: z.string(),
  resolvedAt: z.string().nullable(),
});

export const SnapshotFlashcardSchema = z.object({
  id: z.string().min(1),
  topicId: z.string().min(1),
  subskillId: z.string().min(1),
  sourceSessionId: z.string().min(1),
  cardType: CardTypeSchema,
  front: z.string(),
  back: z.string(),
  status: CardStatusSchema,
  fsrsState: FsrsStateSchema,
  dueAt: z.string(),
  stability: z.number(),
  difficulty: z.number(),
  elapsedDays: z.number().int(),
  scheduledDays: z.number().int(),
  reps: z.number().int(),
  lapses: z.number().int(),
  consecutiveCorrect: z.number().int(),
  lastReviewAt: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

export const SnapshotCardReviewSchema = z.object({
  id: z.string().min(1),
  flashcardId: z.string().min(1),
  rating: z.union([z.literal(1), z.literal(2), z.literal(3), z.literal(4)]),
  elapsedMs: z.number().int().nullable(),
  stateBefore: FsrsStateSchema,
  stateAfter: FsrsStateSchema,
  stabilityAfter: z.number(),
  difficultyAfter: z.number(),
  reviewedAt: z.string(),
});

export const SnapshotKbArticleSchema = z.object({
  id: z.string().min(1),
  topicId: z.string().min(1),
  slug: z.string().min(1),
  title: z.string(),
  overviewMarkdown: z.string(),
  updatedAt: z.string(),
});

export const SnapshotKbSectionSchema = z.object({
  id: z.string().min(1),
  articleId: z.string().min(1),
  subskillId: z.string().nullable(),
  sortOrder: z.number().int(),
  title: z.string(),
  bodyMarkdown: z.string(),
  pitfallsMarkdown: z.string(),
  sourceSessionIdsJson: z.string(),
  sourceCardIdsJson: z.string(),
  userEdited: z.boolean(),
  lastSynthesizedAt: z.string().nullable(),
  updatedAt: z.string(),
});

export const SnapshotKbRevisionSchema = z.object({
  id: z.string().min(1),
  sectionId: z.string().min(1),
  triggerType: KbRevisionTriggerSchema,
  changeSummary: z.string(),
  snapshotTitle: z.string(),
  snapshotBodyMarkdown: z.string(),
  snapshotPitfallsMarkdown: z.string(),
  createdAt: z.string(),
});

export const SnapshotAppSettingSchema = z.object({
  key: z.string().min(1),
  valueJson: z.string(),
  updatedAt: z.string(),
});

export const SkillingSnapshotSchema = z.object({
  version: z.literal(1),
  exportedAt: z.string(),
  topics: z.array(SnapshotTopicSchema),
  subskills: z.array(SnapshotSubskillSchema),
  sessions: z.array(SnapshotSessionSchema),
  messages: z.array(SnapshotMessageSchema),
  misconceptions: z.array(SnapshotMisconceptionSchema),
  flashcards: z.array(SnapshotFlashcardSchema),
  cardReviews: z.array(SnapshotCardReviewSchema),
  kbArticles: z.array(SnapshotKbArticleSchema),
  kbSections: z.array(SnapshotKbSectionSchema),
  kbRevisions: z.array(SnapshotKbRevisionSchema),
  appSettings: z.array(SnapshotAppSettingSchema),
});

export function stripSecretSettings(
  settings: SkillingSnapshot["appSettings"]
): SkillingSnapshot["appSettings"] {
  return settings.filter((row) => !row.key.startsWith("api_key_"));
}

export function serializeSnapshotGz(snapshot: SkillingSnapshot): Buffer {
  const sanitized: SkillingSnapshot = {
    ...snapshot,
    appSettings: stripSecretSettings(snapshot.appSettings),
  };
  return gzipSync(Buffer.from(JSON.stringify(sanitized), "utf8"));
}

export function parseSnapshotBuffer(raw: Buffer): SkillingSnapshot {
  const isGzip = raw.length >= 2 && raw[0] === 0x1f && raw[1] === 0x8b;
  const text = (isGzip ? gunzipSync(raw) : raw).toString("utf8");
  const parsed: unknown = JSON.parse(text);
  const validated = SkillingSnapshotSchema.parse(parsed);
  return {
    ...validated,
    appSettings: stripSecretSettings(validated.appSettings),
  };
}
