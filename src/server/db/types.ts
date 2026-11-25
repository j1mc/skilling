import type {
  CardStatus,
  CardType,
  CreateTopicInput,
  FsrsState,
  KbEntryStatus,
  KbEntrySubtype,
  KbEntryType,
  KbLinkRelation,
  KbRevisionTrigger,
  KbSuggestionStatus,
  SessionStatus,
  SubskillKbStatus,
  TopicSummary,
  TutorPhase,
} from "../../shared/contracts.js";

export type SkillingDbDriver = "sqlite" | "dsql";

export interface TopicRecord {
  id: string;
  slug: string;
  title: string;
  description: string;
  targetLevel: 4 | 5;
  tutorPhase: TutorPhase;
  currentSubskillId: string | null;
  difficultyBias: number;
  createdAt: string;
  updatedAt: string;
}

export interface UpdateTopicRecordInput {
  title?: string;
  description?: string;
  targetLevel?: 4 | 5;
  tutorPhase?: TutorPhase;
  currentSubskillId?: string | null;
  difficultyBias?: number;
}

export interface SubskillRecord {
  id: string;
  topicId: string;
  parentSubskillId: string | null;
  sortOrder: number;
  title: string;
  level: number;
  independentChecks: number;
  unpromptedRecallPassed: boolean;
  kbStatus: SubskillKbStatus;
  updatedAt: string;
}

export interface UpsertSubskillInput {
  id?: string;
  parentSubskillId?: string | null;
  sortOrder: number;
  title: string;
  level?: number;
  independentChecks?: number;
  unpromptedRecallPassed?: boolean;
  kbStatus?: SubskillKbStatus;
}

export interface ApplySubskillCheckInput {
  subskillId: string;
  passed: boolean;
  checkType: "unprompted_recall" | "guided" | "adversarial" | "interleaved";
  newLevel: number;
}

export interface SessionRecord {
  id: string;
  topicId: string;
  status: SessionStatus;
  focusSubskillId: string | null;
  lastExtractedMessageId: string | null;
  summaryMarkdown: string | null;
  startedAt: string;
  closedAt: string | null;
}

export interface UpdateSessionRecordInput {
  status?: SessionStatus;
  focusSubskillId?: string | null;
  lastExtractedMessageId?: string | null;
  summaryMarkdown?: string | null;
  closedAt?: string | null;
}

export interface MessageRecord {
  id: string;
  sessionId: string;
  seq: number;
  role: "user" | "assistant" | "system";
  content: string;
  subskillId: string | null;
  tutorPhase: TutorPhase | null;
  metadataJson: string | null;
  createdAt: string;
}

export interface AppendMessageInput {
  id?: string;
  sessionId: string;
  role: "user" | "assistant" | "system";
  content: string;
  subskillId?: string | null;
  tutorPhase?: TutorPhase | null;
  metadataJson?: string | null;
}

export interface MisconceptionRecord {
  id: string;
  topicId: string;
  subskillId: string;
  sessionId: string;
  description: string;
  resolved: boolean;
  createdAt: string;
  resolvedAt: string | null;
}

export interface UpsertMisconceptionInput {
  topicId: string;
  subskillId: string;
  sessionId: string;
  description: string;
  resolved?: boolean;
}

export interface FlashcardRecord {
  id: string;
  topicId: string;
  subskillId: string;
  sourceSessionId: string;
  cardType: CardType;
  front: string;
  back: string;
  status: CardStatus;
  fsrsState: FsrsState;
  dueAt: string;
  stability: number;
  difficulty: number;
  elapsedDays: number;
  scheduledDays: number;
  reps: number;
  lapses: number;
  consecutiveCorrect: number;
  lastReviewAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface FlashcardWithContextRecord extends FlashcardRecord {
  topicTitle: string;
  topicSlug: string;
  subskillTitle: string;
  subskillLevel: number;
  subskillKbStatus: SubskillKbStatus;
}

export interface CreateFlashcardInput {
  id?: string;
  topicId: string;
  subskillId: string;
  sourceSessionId: string;
  cardType: CardType;
  front: string;
  back: string;
  status?: CardStatus;
  dueAt?: string;
}

export interface UpdateFlashcardInput {
  subskillId?: string;
  cardType?: CardType;
  front?: string;
  back?: string;
  status?: CardStatus;
}

export interface ListFlashcardsFilter {
  topicId?: string;
  subskillId?: string;
  status?: CardStatus | "all";
  fsrsState?: FsrsState;
  dueBeforeIso?: string;
  query?: string;
  limit?: number;
}

export interface CommitSessionCardInput {
  id?: string;
  subskillId: string;
  cardType: CardType;
  front: string;
  back: string;
}

export interface RecordFlashcardReviewInput {
  flashcardId: string;
  rating: 1 | 2 | 3 | 4;
  elapsedMs?: number | null;
  stateBefore: FsrsState;
  stateAfter: FsrsState;
  dueAt: string;
  stabilityAfter: number;
  difficultyAfter: number;
  elapsedDays: number;
  scheduledDays: number;
  reps: number;
  lapses: number;
  consecutiveCorrect: number;
  reviewedAt: string;
}

export interface CardReviewRecord {
  id: string;
  flashcardId: string;
  rating: 1 | 2 | 3 | 4;
  elapsedMs: number | null;
  stateBefore: FsrsState;
  stateAfter: FsrsState;
  stabilityAfter: number;
  difficultyAfter: number;
  reviewedAt: string;
}

export interface CohortMetricRecord {
  topicId: string;
  topicTitle: string;
  topicSlug: string;
  subskillId: string;
  subskillTitle: string;
  sortOrder: number;
  level: number;
  targetLevel: number;
  kbStatus: SubskillKbStatus;
  turnCount: number;
  kbEntryCount: number;
  pendingSuggestionCount: number;
  activeCards: FlashcardRecord[];
}

export interface KbEntryRecord {
  id: string;
  topicId: string | null;
  entryType: KbEntryType;
  subtype: KbEntrySubtype | null;
  slug: string;
  title: string;
  shortDescription: string;
  appliesToJson: string;
  bodyJson: string;
  searchText: string;
  status: KbEntryStatus;
  confidence: number;
  sourceSessionIdsJson: string;
  sourceCardIdsJson: string;
  userEdited: boolean;
  lastSynthesizedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface KbEntrySubskillRecord {
  entryId: string;
  subskillId: string;
  topicId: string;
  sortOrder: number;
}

export interface KbEntryLinkRecord {
  fromEntryId: string;
  toEntryId: string;
  relation: KbLinkRelation;
}

export interface KbEntryRevisionRecord {
  id: string;
  entryId: string;
  triggerType: KbRevisionTrigger;
  changeSummary: string;
  snapshotTitle: string;
  snapshotShortDescription: string;
  snapshotBodyJson: string;
  createdAt: string;
}

export interface KbSuggestionRecord {
  id: string;
  topicId: string;
  subskillId: string | null;
  entryType: KbEntryType;
  subtype: KbEntrySubtype | null;
  targetEntryId: string | null;
  proposedTitle: string;
  rationale: string;
  status: KbSuggestionStatus;
  createdAt: string;
  updatedAt: string;
}

export interface KbSearchHitRecord {
  entryId: string;
  entryType: KbEntryType;
  subtype: KbEntrySubtype | null;
  slug: string;
  title: string;
  shortDescription: string;
  topicId: string | null;
  snippet: string;
  score: number;
}

export interface UpsertKbEntryInput {
  id?: string;
  topicId?: string | null;
  entryType: KbEntryType;
  subtype?: KbEntrySubtype | null;
  slug?: string;
  title: string;
  shortDescription: string;
  appliesToJson?: string;
  bodyJson: string;
  searchText: string;
  status?: KbEntryStatus;
  confidence?: number;
  sourceSessionIdsJson?: string;
  sourceCardIdsJson?: string;
  userEdited?: boolean;
  lastSynthesizedAt?: string | null;
  subskillLinks?: Array<{
    subskillId: string;
    topicId: string;
    sortOrder?: number;
  }>;
  mergeSubskillLinks?: boolean;
  outgoingLinks?: Array<{
    toEntryId: string;
    relation: KbLinkRelation;
  }>;
  revisionTrigger?: KbRevisionTrigger;
  changeSummary?: string;
}

export interface ListKbEntriesFilter {
  entryType?: KbEntryType;
  topicId?: string;
  subskillId?: string;
  status?: KbEntryStatus;
  limit?: number;
}

export interface UpsertKbSuggestionInput {
  topicId: string;
  subskillId?: string | null;
  entryType: KbEntryType;
  subtype?: KbEntrySubtype | null;
  targetEntryId?: string | null;
  proposedTitle: string;
  rationale: string;
}

export interface WorkspaceOverviewCounts {
  topicsCount: number;
  activeTopicsCount: number;
  masteredTopicsCount: number;
  dueCardsCount: number;
  readyCohortsCount: number;
  kbEntriesCount: number;
  pendingKbSuggestionsCount: number;
}

export interface AppSettingRecord {
  key: string;
  valueJson: string;
  updatedAt: string;
}

export interface SkillingSnapshot {
  version: 2;
  exportedAt: string;
  topics: TopicRecord[];
  subskills: SubskillRecord[];
  sessions: SessionRecord[];
  messages: MessageRecord[];
  misconceptions: MisconceptionRecord[];
  flashcards: FlashcardRecord[];
  cardReviews: CardReviewRecord[];
  kbEntries: KbEntryRecord[];
  kbEntrySubskills: KbEntrySubskillRecord[];
  kbEntryLinks: KbEntryLinkRecord[];
  kbEntryRevisions: KbEntryRevisionRecord[];
  kbSuggestions: KbSuggestionRecord[];
  appSettings: AppSettingRecord[];
}

export interface DeleteTopicOptions {
  deleteKbEntries?: boolean;
}

export interface DataStore {
  readonly driver: SkillingDbDriver;
  ping(): Promise<void>;
  close(): Promise<void>;

  getSettingsMap(): Promise<Map<string, string>>;
  applySettingsUpdates(
    updates: Array<{ key: string; value: string | null }>
  ): Promise<void>;

  getWorkspaceOverviewCounts(nowIso: string): Promise<WorkspaceOverviewCounts>;
  listTopics(limit?: number): Promise<TopicSummary[]>;
  getTopicById(id: string): Promise<TopicSummary | null>;
  getTopicRecordById(id: string): Promise<TopicRecord | null>;
  getTopicRecordBySlug(slug: string): Promise<TopicRecord | null>;
  createTopic(input: CreateTopicInput): Promise<TopicSummary>;
  updateTopic(
    topicId: string,
    patch: UpdateTopicRecordInput
  ): Promise<TopicRecord | null>;
  deleteTopic(topicId: string, options?: DeleteTopicOptions): Promise<boolean>;

  upsertSubskills(
    topicId: string,
    subskills: UpsertSubskillInput[]
  ): Promise<SubskillRecord[]>;
  listSubskillsByTopic(topicId: string): Promise<SubskillRecord[]>;
  getSubskillById(subskillId: string): Promise<SubskillRecord | null>;
  applySubskillCheck(
    input: ApplySubskillCheckInput
  ): Promise<SubskillRecord | null>;
  updateSubskillKbStatus(
    subskillId: string,
    kbStatus: SubskillKbStatus
  ): Promise<void>;
  deleteSubskill(subskillId: string): Promise<boolean>;

  upsertMisconception(
    input: UpsertMisconceptionInput
  ): Promise<MisconceptionRecord>;
  listMisconceptionsByTopic(topicId: string): Promise<MisconceptionRecord[]>;

  createSession(
    topicId: string,
    focusSubskillId?: string | null
  ): Promise<SessionRecord>;
  getSessionById(sessionId: string): Promise<SessionRecord | null>;
  listSessionsByTopic(topicId: string): Promise<SessionRecord[]>;
  updateSession(
    sessionId: string,
    patch: UpdateSessionRecordInput
  ): Promise<SessionRecord | null>;
  getOrCreateBookkeepingSession(topicId: string): Promise<SessionRecord>;
  appendMessage(input: AppendMessageInput): Promise<MessageRecord>;
  listMessagesBySession(sessionId: string): Promise<MessageRecord[]>;
  listMessagesByTopic(
    topicId: string,
    limit?: number
  ): Promise<MessageRecord[]>;

  createFlashcards(cards: CreateFlashcardInput[]): Promise<FlashcardRecord[]>;
  listFlashcards(
    filter?: ListFlashcardsFilter
  ): Promise<FlashcardWithContextRecord[]>;
  getFlashcardById(
    cardId: string
  ): Promise<FlashcardWithContextRecord | null>;
  updateFlashcard(
    cardId: string,
    patch: UpdateFlashcardInput
  ): Promise<FlashcardRecord | null>;
  activateSessionDraftCards(
    sessionId: string,
    topicId: string,
    cards: CommitSessionCardInput[]
  ): Promise<FlashcardRecord[]>;
  recordFlashcardReview(
    input: RecordFlashcardReviewInput
  ): Promise<{ card: FlashcardRecord; review: CardReviewRecord } | null>;
  deleteFlashcard(cardId: string): Promise<boolean>;
  listCohortMetrics(topicId?: string): Promise<CohortMetricRecord[]>;

  upsertKbEntry(input: UpsertKbEntryInput): Promise<KbEntryRecord>;
  listKbEntries(filter?: ListKbEntriesFilter): Promise<KbEntryRecord[]>;
  getKbEntryById(id: string): Promise<KbEntryRecord | null>;
  getKbEntryBySlug(slug: string): Promise<KbEntryRecord | null>;
  deleteKbEntry(entryId: string): Promise<boolean>;
  listKbEntrySubskills(filter?: {
    entryId?: string;
    topicId?: string;
    subskillId?: string;
  }): Promise<KbEntrySubskillRecord[]>;
  listKbEntryLinks(entryId: string): Promise<KbEntryLinkRecord[]>;
  upsertKbSuggestions(
    inputs: UpsertKbSuggestionInput[]
  ): Promise<KbSuggestionRecord[]>;
  listKbSuggestions(filter?: {
    topicId?: string;
    subskillId?: string;
    status?: KbSuggestionStatus;
  }): Promise<KbSuggestionRecord[]>;
  getKbSuggestionById(id: string): Promise<KbSuggestionRecord | null>;
  updateKbSuggestionStatus(
    id: string,
    status: KbSuggestionStatus,
    targetEntryId?: string | null
  ): Promise<KbSuggestionRecord | null>;
  searchKbEntries(
    query: string,
    options?: {
      entryType?: KbEntryType;
      topicId?: string;
      limit?: number;
    }
  ): Promise<KbSearchHitRecord[]>;

  exportSnapshot(): Promise<SkillingSnapshot>;
  importSnapshot(snapshot: SkillingSnapshot): Promise<void>;
}
