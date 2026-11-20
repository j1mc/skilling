import { HttpError } from "../httpUtils.js";
import type {
  DataStore,
  KbArticleRecord,
  KbSectionRecord,
  SubskillRecord,
  TopicRecord,
} from "../db/types.js";
import type { LLMService } from "../llm/types.js";

export interface SynthesizeSubskillParams {
  store: DataStore;
  llmService: LLMService;
  subskillId: string;
  forceBypassThreshold?: boolean;
}

export interface SynthesizeSubskillResult {
  topic: TopicRecord;
  subskill: SubskillRecord;
  article: KbArticleRecord;
  section: KbSectionRecord;
}

function parseJsonStringArray(raw: string | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.filter((item): item is string => typeof item === "string")
      : [];
  } catch {
    return [];
  }
}

export function isSubskillSynthesizableNow(params: {
  level: number;
  activeCardsCount: number;
  turnCount: number;
}): boolean {
  return (
    params.level >= 1 || params.activeCardsCount >= 1 || params.turnCount >= 1
  );
}

export async function synthesizeSubskillToKb(
  params: SynthesizeSubskillParams
): Promise<SynthesizeSubskillResult> {
  const { store, llmService, subskillId, forceBypassThreshold = false } = params;
  const subskill = await store.getSubskillById(subskillId);
  if (!subskill) {
    throw new HttpError(404, "NOT_FOUND", `Subskill ${subskillId} not found`);
  }

  const [topic, existingKb, activeCards, misconceptions, topicMessages] =
    await Promise.all([
      store.getTopicRecordById(subskill.topicId),
      store.getKbArticleByTopicId(subskill.topicId),
      store.listFlashcards({ subskillId, status: "active", limit: 100 }),
      store.listMisconceptionsByTopic(subskill.topicId),
      store.listMessagesByTopic(subskill.topicId, 60),
    ]);

  if (!topic) {
    throw new HttpError(404, "NOT_FOUND", `Topic ${subskill.topicId} not found`);
  }

  const taggedMessages = topicMessages.filter(
    (m) => m.subskillId === subskillId
  );
  const relevantMessages =
    taggedMessages.length > 0 ? taggedMessages : topicMessages.slice(-12);

  if (
    forceBypassThreshold &&
    !isSubskillSynthesizableNow({
      level: subskill.level,
      activeCardsCount: activeCards.length,
      turnCount: topicMessages.length,
    })
  ) {
    throw new HttpError(
      400,
      "SUBSKILL_UNSTUDIED",
      "Study this subskill in Socratic Studio or add at least one flashcard before synthesizing."
    );
  }

  const existingSection = existingKb?.sections.find(
    (s) => s.subskillId === subskillId
  );

  const subskillMisconceptions = misconceptions
    .filter((m) => m.subskillId === subskillId)
    .map((m) => `${m.resolved ? "[Resolved] " : "[Open] "}${m.description}`);

  const sessionExcerpts = relevantMessages
    .slice(-12)
    .map((m) => `${m.role === "user" ? "Learner" : "Tutor"}: ${m.content}`);

  const synthesis = await llmService.synthesizeSubskillSection({
    topicTitle: topic.title,
    subskillTitle: subskill.title,
    existingOverviewMarkdown: existingKb?.article.overviewMarkdown ?? "",
    existingSectionMarkdown: existingSection?.bodyMarkdown ?? "",
    existingPitfallsMarkdown: existingSection?.pitfallsMarkdown ?? "",
    userEdited: existingSection?.userEdited ?? false,
    graduatedCards: activeCards.map((c) => ({
      id: c.id,
      cardType: c.cardType,
      front: c.front,
      back: c.back,
    })),
    resolvedMisconceptions: subskillMisconceptions,
    sessionExcerpts,
  });

  const mergedOverview =
    synthesis.overviewDeltaMarkdown.trim() ||
    existingKb?.article.overviewMarkdown ||
    topic.description ||
    `Living reference notes for ${topic.title}.`;

  const article = await store.upsertKbArticle({
    id: existingKb?.article.id,
    topicId: topic.id,
    slug: topic.slug,
    title: topic.title,
    overviewMarkdown: mergedOverview,
  });

  const sourceSessionIds = Array.from(
    new Set([
      ...parseJsonStringArray(existingSection?.sourceSessionIdsJson),
      ...relevantMessages.map((m) => m.sessionId),
      ...activeCards.map((c) => c.sourceSessionId),
    ])
  );

  const sourceCardIds = Array.from(
    new Set([
      ...parseJsonStringArray(existingSection?.sourceCardIdsJson),
      ...activeCards.map((c) => c.id),
    ])
  );

  const now = new Date().toISOString();
  const section = await store.upsertKbSection({
    id: existingSection?.id,
    articleId: article.id,
    subskillId,
    sortOrder: existingSection?.sortOrder ?? subskill.sortOrder,
    title: synthesis.sectionTitle.trim() || subskill.title,
    bodyMarkdown: synthesis.bodyMarkdown,
    pitfallsMarkdown: synthesis.pitfallsMarkdown,
    sourceSessionIdsJson: JSON.stringify(sourceSessionIds),
    sourceCardIdsJson: JSON.stringify(sourceCardIds),
    userEdited: existingSection?.userEdited ?? false,
    lastSynthesizedAt: now,
    revisionTrigger: existingSection ? "ai_merge" : "ai_initial",
    changeSummary: synthesis.changeSummary,
  });

  await store.updateSubskillKbStatus(subskillId, "migrated");
  const updatedSubskill = (await store.getSubskillById(subskillId)) ?? {
    ...subskill,
    kbStatus: "migrated",
  };

  return {
    topic,
    subskill: updatedSubskill,
    article,
    section,
  };
}
