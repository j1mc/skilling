import type {
  CardStatus,
  CardType,
  CreateTopicInput,
  FsrsState,
  KbRevisionTrigger,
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
  articleSlug: string | null;
  sectionId: string | null;
  activeCards: FlashcardRecord[];
}

export interface KbArticleRecord {
  id: string;
  topicId: string;
  slug: string;
  title: string;
  overviewMarkdown: string;
  updatedAt: string;
}

export interface KbArticleSummaryRecord extends KbArticleRecord {
  sectionCount: number;
  migratedSubskillCount: number;
  totalSubskillCount: number;
}

export interface UpsertKbArticleInput {
  id?: string;
  topicId: string;
  slug: string;
  title: string;
  overviewMarkdown?: string;
}

export interface KbSectionRecord {
  id: string;
  articleId: string;
  subskillId: string | null;
  sortOrder: number;
  title: string;
  bodyMarkdown: string;
  pitfallsMarkdown: string;
  sourceSessionIdsJson: string;
  sourceCardIdsJson: string;
  userEdited: boolean;
  lastSynthesizedAt: string | null;
  updatedAt: string;
}

export interface UpsertKbSectionInput {
  id?: string;
  articleId: string;
  subskillId?: string | null;
  sortOrder?: number;
  title: string;
  bodyMarkdown: string;
  pitfallsMarkdown?: string;
  sourceSessionIdsJson?: string;
  sourceCardIdsJson?: string;
  userEdited?: boolean;
  lastSynthesizedAt?: string | null;
  revisionTrigger?: KbRevisionTrigger;
  changeSummary?: string;
}

export interface KbRevisionRecord {
  id: string;
  sectionId: string;
  triggerType: KbRevisionTrigger;
  changeSummary: string;
  snapshotTitle: string;
  snapshotBodyMarkdown: string;
  snapshotPitfallsMarkdown: string;
  createdAt: string;
}

export interface KbRevisionWithSectionRecord extends KbRevisionRecord {
  sectionTitle: string;
}

export interface KbSearchHit {
  docKind: "section" | "overview";
  articleId: string;
  articleSlug: string;
  articleTitle: string;
  sectionId: string | null;
  sectionTitle: string | null;
  snippet: string;
  score: number;
}

export interface WorkspaceOverviewCounts {
  topicsCount: number;
  activeTopicsCount: number;
  masteredTopicsCount: number;
  dueCardsCount: number;
  readyCohortsCount: number;
  kbArticlesCount: number;
}

export interface AppSettingRecord {
  key: string;
  valueJson: string;
  updatedAt: string;
}

export interface SkillingSnapshot {
  version: 1;
  exportedAt: string;
  topics: TopicRecord[];
  subskills: SubskillRecord[];
  sessions: SessionRecord[];
  messages: MessageRecord[];
  misconceptions: MisconceptionRecord[];
  flashcards: FlashcardRecord[];
  cardReviews: CardReviewRecord[];
  kbArticles: KbArticleRecord[];
  kbSections: KbSectionRecord[];
  kbRevisions: KbRevisionRecord[];
  appSettings: AppSettingRecord[];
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
  deleteTopic(topicId: string): Promise<boolean>;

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

  upsertKbArticle(input: UpsertKbArticleInput): Promise<KbArticleRecord>;
  listKbArticleSummaries(): Promise<KbArticleSummaryRecord[]>;
  getKbArticleBySlug(
    slug: string
  ): Promise<{ article: KbArticleRecord; sections: KbSectionRecord[] } | null>;
  getKbArticleByTopicId(
    topicId: string
  ): Promise<{ article: KbArticleRecord; sections: KbSectionRecord[] } | null>;
  getKbSectionById(sectionId: string): Promise<KbSectionRecord | null>;
  upsertKbSection(input: UpsertKbSectionInput): Promise<KbSectionRecord>;
  deleteKbSection(sectionId: string): Promise<boolean>;
  listKbRevisionsByArticle(
    articleId: string
  ): Promise<KbRevisionWithSectionRecord[]>;
  restoreKbRevision(
    sectionId: string,
    revisionId: string
  ): Promise<KbSectionRecord | null>;
  searchKb(query: string, limit?: number): Promise<KbSearchHit[]>;

  exportSnapshot(): Promise<SkillingSnapshot>;
  importSnapshot(snapshot: SkillingSnapshot): Promise<void>;
}
