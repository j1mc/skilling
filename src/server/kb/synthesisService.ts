import type {
  KbCatalogResponse,
  KbEntryDetailDto,
  KbEntryPageResponse,
  KbEntrySubtype,
  KbEntrySummaryDto,
  KbEntryType,
  KbGlossaryItemDto,
  KbRelatedLinkDto,
  KbSuggestionDto,
  KbTopicHubResponse,
} from "../../shared/contracts.js";
import {
  GenerateKbEntryInputSchema,
  flattenKbEntrySearchText,
  isSharedKbEntryType,
  parseKbEntryBody,
  parseTypedKbEntryBody,
} from "../../shared/contracts.js";
import { slugifyTitle } from "../db/sqliteDataStore.js";
import type {
  DataStore,
  KbEntryRecord,
  KbEntrySubskillRecord,
  KbSuggestionRecord,
  SubskillRecord,
  TopicRecord,
} from "../db/types.js";
import { buildExtractionTranscript } from "../flashcards/extractionQuality.js";
import { HttpError } from "../httpUtils.js";
import type { LLMService } from "../llm/types.js";
import { parseTypedKbQuery } from "./searchTokenizer.js";

function parseJsonStringArray(raw: string | undefined | null): string[] {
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

function toEntrySummaryDto(
  entry: KbEntryRecord,
  topicById: Map<string, TopicRecord>,
  subskillsByEntryId: Map<string, Array<{ id: string; title: string }>>
): KbEntrySummaryDto {
  const topic = entry.topicId ? topicById.get(entry.topicId) : undefined;
  return {
    id: entry.id,
    topicId: entry.topicId,
    topicSlug: topic?.slug ?? null,
    topicTitle: topic?.title ?? null,
    entryType: entry.entryType,
    subtype: entry.subtype,
    slug: entry.slug,
    title: entry.title,
    shortDescription: entry.shortDescription,
    appliesTo: parseJsonStringArray(entry.appliesToJson),
    status: entry.status,
    confidence: entry.confidence,
    userEdited: entry.userEdited,
    subskills: subskillsByEntryId.get(entry.id) ?? [],
    updatedAt: entry.updatedAt,
  };
}

function toSuggestionDto(
  sg: KbSuggestionRecord,
  subskillTitleById: Map<string, string>
): KbSuggestionDto {
  return {
    id: sg.id,
    topicId: sg.topicId,
    subskillId: sg.subskillId,
    subskillTitle: sg.subskillId
      ? subskillTitleById.get(sg.subskillId) ?? null
      : null,
    entryType: sg.entryType,
    subtype: sg.subtype,
    targetEntryId: sg.targetEntryId,
    proposedTitle: sg.proposedTitle,
    rationale: sg.rationale,
    status: sg.status,
    createdAt: sg.createdAt,
    updatedAt: sg.updatedAt,
  };
}

function buildEntrySubskillRefMap(
  entrySubskills: KbEntrySubskillRecord[],
  subskillTitleById: Map<string, string>
): Map<string, Array<{ id: string; title: string }>> {
  const out = new Map<string, Array<{ id: string; title: string }>>();
  for (const link of entrySubskills) {
    const title = subskillTitleById.get(link.subskillId);
    if (!title) continue;
    const list = out.get(link.entryId) ?? [];
    if (!list.some((item) => item.id === link.subskillId)) {
      list.push({ id: link.subskillId, title });
    }
    out.set(link.entryId, list);
  }
  return out;
}

async function loadSubskillTitlesByIds(
  store: DataStore,
  topicIds: string[]
): Promise<Map<string, string>> {
  const map = new Map<string, string>();
  const uniqueIds = Array.from(new Set(topicIds));
  const lists = await Promise.all(
    uniqueIds.map((id) => store.listSubskillsByTopic(id))
  );
  for (const list of lists) {
    for (const s of list) map.set(s.id, s.title);
  }
  return map;
}

export async function planKbGapsForTopic(params: {
  store: DataStore;
  llmService: LLMService;
  topicId: string;
  subskillId?: string | null;
  sessionId?: string | null;
}): Promise<{ suggestions: KbSuggestionDto[]; createdCount: number }> {
  const { store, llmService, topicId, subskillId, sessionId } = params;

  const [
    topic,
    subskills,
    misconceptions,
    activeCards,
    messages,
    allEntries,
    topicEntrySubskills,
  ] = await Promise.all([
    store.getTopicRecordById(topicId),
    store.listSubskillsByTopic(topicId),
    store.listMisconceptionsByTopic(topicId),
    store.listFlashcards({ topicId, status: "active", limit: 200 }),
    sessionId
      ? store.listMessagesBySession(sessionId)
      : store.listMessagesByTopic(topicId, 60),
    store.listKbEntries({ limit: 300 }),
    store.listKbEntrySubskills({ topicId }),
  ]);

  if (!topic) {
    throw new HttpError(404, "NOT_FOUND", `Topic ${topicId} not found`);
  }

  const relevantEntries = allEntries.filter(
    (e) => e.topicId === topicId || isSharedKbEntryType(e.entryType)
  );
  const subIdsByEntry = new Map<string, string[]>();
  for (const link of topicEntrySubskills) {
    const list = subIdsByEntry.get(link.entryId) ?? [];
    list.push(link.subskillId);
    subIdsByEntry.set(link.entryId, list);
  }

  const validSubskillIds = new Set(subskills.map((s) => s.id));
  const validEntryIds = new Set(relevantEntries.map((e) => e.id));
  const existingTitleKeys = new Set(
    relevantEntries.map(
      (e) => `${e.entryType}:${e.title.trim().toLowerCase()}`
    )
  );

  const planResult = await llmService.planKbEntries({
    topicTitle: topic.title,
    topicDescription: topic.description,
    focusSubskillId:
      subskillId && validSubskillIds.has(subskillId) ? subskillId : null,
    subskills: subskills.map((s) => ({
      id: s.id,
      title: s.title,
      level: s.level,
      kbStatus: s.kbStatus,
    })),
    existingEntries: relevantEntries.map((e) => ({
      id: e.id,
      entryType: e.entryType,
      subtype: e.subtype,
      slug: e.slug,
      title: e.title,
      topicId: e.topicId,
      subskillIds: subIdsByEntry.get(e.id) ?? [],
    })),
    misconceptions: misconceptions.map((m) => ({
      subskillId: m.subskillId,
      description: m.description,
      resolved: m.resolved,
    })),
    graduatedCards: activeCards.map((c) => ({
      subskillId: c.subskillId,
      cardType: c.cardType,
      front: c.front,
      back: c.back,
    })),
    transcript: buildExtractionTranscript(messages.slice(-24)),
  });

  const inputs = planResult.suggestions
    .filter((s) => {
      const targetId =
        s.targetEntryId && validEntryIds.has(s.targetEntryId)
          ? s.targetEntryId
          : null;
      if (targetId) return true;
      const key = `${s.entryType}:${s.proposedTitle.trim().toLowerCase()}`;
      return !existingTitleKeys.has(key);
    })
    .map((s) => ({
      topicId,
      subskillId:
        s.subskillId && validSubskillIds.has(s.subskillId)
          ? s.subskillId
          : subskillId && validSubskillIds.has(subskillId)
            ? subskillId
            : null,
      entryType: s.entryType,
      subtype: s.subtype,
      targetEntryId:
        s.targetEntryId && validEntryIds.has(s.targetEntryId)
          ? s.targetEntryId
          : null,
      proposedTitle: s.proposedTitle.trim(),
      rationale: s.rationale.trim(),
    }));

  const created = await store.upsertKbSuggestions(inputs);
  const allPending = await store.listKbSuggestions({
    topicId,
    status: "pending",
  });
  const subTitleMap = new Map(subskills.map((s) => [s.id, s.title]));

  return {
    suggestions: allPending.map((sg) => toSuggestionDto(sg, subTitleMap)),
    createdCount: created.length,
  };
}

export async function generateKbEntryFromInput(params: {
  store: DataStore;
  llmService: LLMService;
  input: unknown;
}): Promise<KbEntryPageResponse> {
  const { store, llmService } = params;
  const parsed = GenerateKbEntryInputSchema.parse(params.input);

  let suggestion: KbSuggestionRecord | null = null;
  let entryType: KbEntryType;
  let subtype: KbEntrySubtype | null = null;
  let requestedTitle: string;
  let contextTopicId: string | null = null;
  let explicitSubskillIds: string[] = [];
  let targetEntryId: string | null = null;
  let rationale: string | undefined;
  let focusPrompt: string | undefined;

  if ("suggestionId" in parsed) {
    suggestion = await store.getKbSuggestionById(parsed.suggestionId);
    if (!suggestion) {
      throw new HttpError(
        404,
        "NOT_FOUND",
        `Suggestion ${parsed.suggestionId} not found`
      );
    }
    entryType = suggestion.entryType;
    subtype = suggestion.subtype;
    requestedTitle = suggestion.proposedTitle;
    contextTopicId = suggestion.topicId;
    if (suggestion.subskillId) {
      explicitSubskillIds = [suggestion.subskillId];
    }
    targetEntryId = suggestion.targetEntryId;
    rationale = suggestion.rationale;
  } else {
    entryType = parsed.entryType;
    subtype = parsed.subtype ?? null;
    requestedTitle = parsed.title;
    contextTopicId = parsed.topicId ?? null;
    explicitSubskillIds = parsed.subskillIds ?? [];
    targetEntryId = parsed.targetEntryId ?? null;
    focusPrompt = parsed.focusPrompt;
  }

  const isShared = isSharedKbEntryType(entryType);
  if (!isShared && !contextTopicId && !targetEntryId) {
    throw new HttpError(
      400,
      "TOPIC_REQUIRED",
      `A study topic is required to generate a ${entryType} page.`
    );
  }

  let existingEntry = targetEntryId
    ? await store.getKbEntryById(targetEntryId)
    : null;
  if (existingEntry && !contextTopicId) {
    contextTopicId = existingEntry.topicId;
  }

  const allEntries = await store.listKbEntries({ limit: 350 });
  if (!existingEntry && isShared) {
    const titleKey = requestedTitle.trim().toLowerCase();
    const candidateSlug = slugifyTitle(requestedTitle);
    existingEntry =
      allEntries.find(
        (e) =>
          e.entryType === entryType &&
          (e.title.trim().toLowerCase() === titleKey ||
            e.slug === candidateSlug)
      ) ?? null;
  }

  const persistedTopicId = isShared
    ? null
    : contextTopicId ?? existingEntry?.topicId ?? null;

  const [topic, subskills, misconceptions, activeCards, topicMessages] =
    contextTopicId
      ? await Promise.all([
          store.getTopicRecordById(contextTopicId),
          store.listSubskillsByTopic(contextTopicId),
          store.listMisconceptionsByTopic(contextTopicId),
          store.listFlashcards({
            topicId: contextTopicId,
            status: "active",
            limit: 150,
          }),
          store.listMessagesByTopic(contextTopicId, 60),
        ])
      : [null, [] as SubskillRecord[], [], [], []];

  const validSubMap = new Map(subskills.map((s) => [s.id, s]));
  const selectedSubskills =
    explicitSubskillIds.length > 0
      ? explicitSubskillIds
          .map((id) => validSubMap.get(id))
          .filter((s): s is SubskillRecord => Boolean(s))
      : subskills;
  const selectedSubIds = new Set(selectedSubskills.map((s) => s.id));

  const relevantCards =
    selectedSubIds.size > 0
      ? activeCards.filter((c) => selectedSubIds.has(c.subskillId))
      : activeCards;
  const relevantMisconceptions =
    selectedSubIds.size > 0
      ? misconceptions.filter((m) => selectedSubIds.has(m.subskillId))
      : misconceptions;
  const taggedMsgs =
    selectedSubIds.size > 0
      ? topicMessages.filter(
          (m) => m.subskillId && selectedSubIds.has(m.subskillId)
        )
      : [];
  const relevantMessages = (
    taggedMsgs.length >= 4 ? taggedMsgs : topicMessages
  ).slice(-24);

  const linkableEntries = allEntries.filter(
    (e) =>
      e.id !== existingEntry?.id &&
      (isSharedKbEntryType(e.entryType) ||
        (contextTopicId ? e.topicId === contextTopicId : true))
  );
  const entryBySlug = new Map(linkableEntries.map((e) => [e.slug, e]));

  const generated = await llmService.generateKbEntry({
    entryType,
    subtype,
    requestedTitle,
    rationale,
    focusPrompt,
    topicTitle: topic?.title ?? null,
    subskills: selectedSubskills.map((s) => ({
      id: s.id,
      title: s.title,
      level: s.level,
    })),
    existingEntry: existingEntry
      ? {
          id: existingEntry.id,
          slug: existingEntry.slug,
          title: existingEntry.title,
          shortDescription: existingEntry.shortDescription,
          appliesTo: parseJsonStringArray(existingEntry.appliesToJson),
          userEdited: existingEntry.userEdited,
          body: parseKbEntryBody(
            existingEntry.entryType,
            existingEntry.bodyJson
          ),
        }
      : null,
    graduatedCards: relevantCards.slice(0, 25).map((c) => ({
      cardType: c.cardType,
      front: c.front,
      back: c.back,
    })),
    misconceptions: relevantMisconceptions.map((m) => ({
      description: m.description,
      resolved: m.resolved,
    })),
    transcript: buildExtractionTranscript(relevantMessages),
    linkableEntries: linkableEntries.slice(0, 60).map((e) => ({
      slug: e.slug,
      title: e.title,
      entryType: e.entryType,
    })),
  });

  const mergedSessionIds = Array.from(
    new Set([
      ...parseJsonStringArray(existingEntry?.sourceSessionIdsJson),
      ...relevantMessages.map((m) => m.sessionId),
      ...relevantCards.map((c) => c.sourceSessionId),
    ])
  );
  const mergedCardIds = Array.from(
    new Set([
      ...parseJsonStringArray(existingEntry?.sourceCardIdsJson),
      ...relevantCards.map((c) => c.id),
    ])
  );

  const typedBody = parseTypedKbEntryBody(entryType, generated.body);
  const searchText = flattenKbEntrySearchText({
    ...typedBody,
    title: generated.title,
    shortDescription: generated.shortDescription,
    appliesTo: generated.appliesTo,
  });

  const subskillLinks =
    topic && selectedSubskills.length > 0
      ? selectedSubskills.map((s) => ({
          subskillId: s.id,
          topicId: topic.id,
          sortOrder: s.sortOrder,
        }))
      : undefined;

  const outgoingLinks = generated.relatedLinks
    .map((l) => {
      const target = entryBySlug.get(l.slug);
      return target ? { toEntryId: target.id, relation: l.relation } : null;
    })
    .filter((l): l is NonNullable<typeof l> => Boolean(l));

  const now = new Date().toISOString();
  const saved = await store.upsertKbEntry({
    id: existingEntry?.id,
    topicId: persistedTopicId,
    entryType,
    subtype,
    title: generated.title.trim() || requestedTitle,
    shortDescription: generated.shortDescription.trim(),
    appliesToJson: JSON.stringify(generated.appliesTo),
    bodyJson: JSON.stringify(generated.body),
    searchText,
    status: "published",
    confidence: generated.confidence,
    sourceSessionIdsJson: JSON.stringify(mergedSessionIds),
    sourceCardIdsJson: JSON.stringify(mergedCardIds),
    userEdited: existingEntry?.userEdited ?? false,
    lastSynthesizedAt: now,
    subskillLinks,
    mergeSubskillLinks: isShared,
    outgoingLinks,
    revisionTrigger: existingEntry ? "ai_merge" : "ai_initial",
    changeSummary: existingEntry
      ? "Regenerated structured KB entry"
      : "Initial structured KB generation",
  });

  for (const sub of selectedSubskills) {
    if (sub.kbStatus !== "migrated") {
      await store.updateSubskillKbStatus(sub.id, "migrated");
    }
  }

  if (suggestion) {
    await store.updateKbSuggestionStatus(suggestion.id, "generated", saved.id);
  }

  return buildKbEntryPageResponse(store, saved.slug);
}

export async function buildKbCatalogResponse(
  store: DataStore,
  options: {
    type?: KbEntryType;
    topicId?: string;
    q?: string;
    limit?: number;
  } = {}
): Promise<KbCatalogResponse> {
  const rawQuery = options.q?.trim() ?? "";
  const parsedQuery = parseTypedKbQuery(rawQuery);
  const effectiveType = parsedQuery.entryTypeFilter ?? options.type;
  const topicFilterId = options.topicId?.trim() || undefined;

  const [topicsList, allEntries, allEntrySubskills, allPendingSuggestions] =
    await Promise.all([
      store.listTopics(100),
      store.listKbEntries({ limit: 400 }),
      store.listKbEntrySubskills({}),
      store.listKbSuggestions({ status: "pending" }),
    ]);

  const topicRecords = (
    await Promise.all(topicsList.map((t) => store.getTopicRecordById(t.id)))
  ).filter((t): t is TopicRecord => Boolean(t));
  const topicById = new Map(topicRecords.map((t) => [t.id, t]));

  const subTitleById = await loadSubskillTitlesByIds(
    store,
    topicRecords.map((t) => t.id)
  );
  const subRefsByEntry = buildEntrySubskillRefMap(
    allEntrySubskills,
    subTitleById
  );

  const entryIdsByTopic = new Map<string, Set<string>>();
  for (const e of allEntries) {
    if (e.topicId) {
      const set = entryIdsByTopic.get(e.topicId) ?? new Set();
      set.add(e.id);
      entryIdsByTopic.set(e.topicId, set);
    }
  }
  for (const link of allEntrySubskills) {
    const set = entryIdsByTopic.get(link.topicId) ?? new Set();
    set.add(link.entryId);
    entryIdsByTopic.set(link.topicId, set);
  }

  const pendingByTopic = new Map<string, number>();
  for (const sg of allPendingSuggestions) {
    pendingByTopic.set(sg.topicId, (pendingByTopic.get(sg.topicId) ?? 0) + 1);
  }

  const scopedEntrySet = topicFilterId
    ? entryIdsByTopic.get(topicFilterId) ?? new Set<string>()
    : null;
  const topicScopedEntries = scopedEntrySet
    ? allEntries.filter((e) => scopedEntrySet.has(e.id))
    : allEntries;

  const countsByType = {
    all: topicScopedEntries.length,
    task: topicScopedEntries.filter((e) => e.entryType === "task").length,
    concept: topicScopedEntries.filter((e) => e.entryType === "concept").length,
    reference: topicScopedEntries.filter((e) => e.entryType === "reference")
      .length,
    glossary: topicScopedEntries.filter((e) => e.entryType === "glossary")
      .length,
  };

  const filteredEntries = effectiveType
    ? topicScopedEntries.filter((e) => e.entryType === effectiveType)
    : topicScopedEntries;

  const rawHits = parsedQuery.textQuery
    ? await store.searchKbEntries(parsedQuery.textQuery, {
        entryType: effectiveType,
        topicId: topicFilterId,
        limit: options.limit ?? 25,
      })
    : [];

  return {
    entries: filteredEntries.map((e) =>
      toEntrySummaryDto(e, topicById, subRefsByEntry)
    ),
    countsByType,
    topics: topicsList.map((t) => ({
      id: t.id,
      slug: t.slug,
      title: t.title,
      entryCount: entryIdsByTopic.get(t.id)?.size ?? 0,
      pendingSuggestionCount: pendingByTopic.get(t.id) ?? 0,
      subskillCount: t.subskillCount,
    })),
    hits: rawHits.map((h) => {
      const topic = h.topicId ? topicById.get(h.topicId) : undefined;
      return {
        entryId: h.entryId,
        entryType: h.entryType,
        subtype: h.subtype,
        slug: h.slug,
        title: h.title,
        shortDescription: h.shortDescription,
        topicSlug: topic?.slug ?? null,
        topicTitle: topic?.title ?? null,
        snippet: h.snippet,
        score: h.score,
      };
    }),
    query: rawQuery,
  };
}

export async function buildKbTopicHubResponse(
  store: DataStore,
  topicSlug: string
): Promise<KbTopicHubResponse> {
  const topic = await store.getTopicRecordBySlug(topicSlug);
  if (!topic) {
    throw new HttpError(404, "NOT_FOUND", `Topic "${topicSlug}" not found`);
  }

  const [subskills, entries, entrySubskills, suggestions] = await Promise.all([
    store.listSubskillsByTopic(topic.id),
    store.listKbEntries({ topicId: topic.id, limit: 200 }),
    store.listKbEntrySubskills({ topicId: topic.id }),
    store.listKbSuggestions({ topicId: topic.id, status: "pending" }),
  ]);

  const topicById = new Map([[topic.id, topic]]);
  const subTitleById = new Map(subskills.map((s) => [s.id, s.title]));
  const subRefsByEntry = buildEntrySubskillRefMap(entrySubskills, subTitleById);

  const entryDtoById = new Map<string, KbEntrySummaryDto>();
  for (const e of entries) {
    entryDtoById.set(
      e.id,
      toEntrySummaryDto(e, topicById, subRefsByEntry)
    );
  }

  const entryIdsBySubskill = new Map<string, string[]>();
  for (const link of entrySubskills) {
    const list = entryIdsBySubskill.get(link.subskillId) ?? [];
    list.push(link.entryId);
    entryIdsBySubskill.set(link.subskillId, list);
  }

  const suggestionDtos = suggestions.map((sg) =>
    toSuggestionDto(sg, subTitleById)
  );

  return {
    topic,
    subskills: subskills.map((sub) => {
      const subEntries = (entryIdsBySubskill.get(sub.id) ?? [])
        .map((id) => entryDtoById.get(id))
        .filter((dto): dto is KbEntrySummaryDto => Boolean(dto));
      const subSuggestions = suggestionDtos.filter(
        (sg) => sg.subskillId === sub.id
      );
      return {
        subskill: sub,
        entries: subEntries,
        suggestions: subSuggestions,
        coverage: {
          hasConcept: subEntries.some((e) => e.entryType === "concept"),
          hasTask: subEntries.some((e) => e.entryType === "task"),
          referenceCount: subEntries.filter(
            (e) => e.entryType === "reference"
          ).length,
          glossaryCount: subEntries.filter((e) => e.entryType === "glossary")
            .length,
        },
      };
    }),
    entries: Array.from(entryDtoById.values()),
    suggestions: suggestionDtos,
  };
}

export async function buildKbEntryPageResponse(
  store: DataStore,
  slug: string
): Promise<KbEntryPageResponse> {
  const entry = await store.getKbEntryBySlug(slug);
  if (!entry) {
    throw new HttpError(
      404,
      "NOT_FOUND",
      `Knowledgebase entry "${slug}" not found`
    );
  }

  const [links, entrySubskills] = await Promise.all([
    store.listKbEntryLinks(entry.id),
    store.listKbEntrySubskills({ entryId: entry.id }),
  ]);

  const linkedIds = Array.from(
    new Set(
      links.map((l) =>
        l.fromEntryId === entry.id ? l.toEntryId : l.fromEntryId
      )
    )
  );
  const linkedRecords = (
    await Promise.all(linkedIds.map((id) => store.getKbEntryById(id)))
  ).filter((r): r is KbEntryRecord => Boolean(r));

  const linkedSubskills = await Promise.all(
    linkedRecords.map((r) => store.listKbEntrySubskills({ entryId: r.id }))
  );
  const allEntrySubskills = [...entrySubskills, ...linkedSubskills.flat()];

  const topicIds = new Set<string>();
  if (entry.topicId) topicIds.add(entry.topicId);
  for (const r of linkedRecords) {
    if (r.topicId) topicIds.add(r.topicId);
  }
  for (const s of allEntrySubskills) {
    topicIds.add(s.topicId);
  }

  const topicRecords = (
    await Promise.all(
      Array.from(topicIds).map((id) => store.getTopicRecordById(id))
    )
  ).filter((t): t is TopicRecord => Boolean(t));
  const topicById = new Map(topicRecords.map((t) => [t.id, t]));
  const subTitleById = await loadSubskillTitlesByIds(
    store,
    Array.from(topicIds)
  );
  const subRefsByEntry = buildEntrySubskillRefMap(
    allEntrySubskills,
    subTitleById
  );

  const summaryDto = toEntrySummaryDto(entry, topicById, subRefsByEntry);
  const detailDto = buildEntryDetailDto(entry, summaryDto);

  const linkedById = new Map(linkedRecords.map((r) => [r.id, r]));
  const relatedLinks: KbRelatedLinkDto[] = [];
  for (const l of links) {
    const isOutgoing = l.fromEntryId === entry.id;
    const other = linkedById.get(isOutgoing ? l.toEntryId : l.fromEntryId);
    if (!other) continue;
    relatedLinks.push({
      relation: l.relation,
      direction: isOutgoing ? "outgoing" : "incoming",
      entry: toEntrySummaryDto(other, topicById, subRefsByEntry),
    });
  }

  const usedTopicSet = new Set<string>();
  if (entry.topicId) usedTopicSet.add(entry.topicId);
  for (const s of entrySubskills) usedTopicSet.add(s.topicId);
  for (const rl of relatedLinks) {
    if (rl.direction === "incoming" && rl.entry.topicId) {
      usedTopicSet.add(rl.entry.topicId);
    }
  }

  const usedInTopics = Array.from(usedTopicSet)
    .map((id) => topicById.get(id))
    .filter((t): t is TopicRecord => Boolean(t))
    .map((t) => ({ id: t.id, slug: t.slug, title: t.title }));

  return {
    entry: detailDto,
    relatedLinks,
    usedInTopics,
  };
}

function buildEntryDetailDto(
  entry: KbEntryRecord,
  summaryDto: KbEntrySummaryDto
): KbEntryDetailDto {
  const base = {
    id: summaryDto.id,
    topicId: summaryDto.topicId,
    topicSlug: summaryDto.topicSlug,
    topicTitle: summaryDto.topicTitle,
    slug: summaryDto.slug,
    title: summaryDto.title,
    shortDescription: summaryDto.shortDescription,
    appliesTo: summaryDto.appliesTo,
    status: summaryDto.status,
    confidence: summaryDto.confidence,
    userEdited: summaryDto.userEdited,
    subskills: summaryDto.subskills,
    updatedAt: summaryDto.updatedAt,
    sourceSessionIds: parseJsonStringArray(entry.sourceSessionIdsJson),
    sourceCardIds: parseJsonStringArray(entry.sourceCardIdsJson),
    lastSynthesizedAt: entry.lastSynthesizedAt,
    createdAt: entry.createdAt,
  };

  switch (entry.entryType) {
    case "task":
      return {
        ...base,
        entryType: "task",
        subtype:
          entry.subtype === "troubleshooting" || entry.subtype === "procedure"
            ? entry.subtype
            : null,
        body: parseKbEntryBody("task", entry.bodyJson),
      };
    case "concept":
      return {
        ...base,
        entryType: "concept",
        subtype: null,
        body: parseKbEntryBody("concept", entry.bodyJson),
      };
    case "reference":
      return {
        ...base,
        entryType: "reference",
        subtype:
          entry.subtype === "command" ||
          entry.subtype === "config_file" ||
          entry.subtype === "lookup_table"
            ? entry.subtype
            : null,
        body: parseKbEntryBody("reference", entry.bodyJson),
      };
    case "glossary":
      return {
        ...base,
        entryType: "glossary",
        subtype: null,
        body: parseKbEntryBody("glossary", entry.bodyJson),
      };
  }
}

export async function dismissKbSuggestionById(
  store: DataStore,
  suggestionId: string
): Promise<KbSuggestionDto | null> {
  const updated = await store.updateKbSuggestionStatus(suggestionId, "dismissed");
  if (!updated) {
    return null;
  }
  const subskill = updated.subskillId
    ? await store.getSubskillById(updated.subskillId)
    : null;
  const subTitleMap = subskill
    ? new Map([[subskill.id, subskill.title]])
    : new Map<string, string>();
  return toSuggestionDto(updated, subTitleMap);
}

export async function listKbGlossaryItems(
  store: DataStore
): Promise<KbGlossaryItemDto[]> {
  const entries = await store.listKbEntries({
    entryType: "glossary",
    status: "published",
    limit: 300,
  });
  const items: KbGlossaryItemDto[] = [];
  for (const entry of entries) {
    try {
      const body = parseKbEntryBody("glossary", entry.bodyJson);
      items.push({
        id: entry.id,
        slug: entry.slug,
        term: body.term || entry.title,
        aliases: body.aliases ?? [],
        definition: body.definition,
        shortDescription: entry.shortDescription,
      });
    } catch {
      // Skip malformed entry rows gracefully rather than breaking all pages
    }
  }
  return items;
}
