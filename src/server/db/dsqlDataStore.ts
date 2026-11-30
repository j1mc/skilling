import { randomUUID } from "node:crypto";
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
import { indexDocumentTokens, parseSearchQuery } from "../kb/searchTokenizer.js";
import { recordDsqlOccRetry } from "../observability/logger.js";
import {
  type DsqlPoolLike,
} from "./dsqlPool.js";
import {
  withDsqlTransaction,
  type DsqlTransactionClient,
  type DsqlTransactionOptions,
} from "./dsqlTransaction.js";
import { stripSecretSettings } from "./snapshot.js";
import { slugifyTitle } from "./sqliteDataStore.js";
import type {
  AppendMessageInput,
  ApplySubskillCheckInput,
  CardReviewRecord,
  CohortMetricRecord,
  CommitSessionCardInput,
  CreateFlashcardInput,
  DataStore,
  DeleteTopicOptions,
  FlashcardRecord,
  FlashcardWithContextRecord,
  KbEntryLinkRecord,
  KbEntryRecord,
  KbEntryRevisionRecord,
  KbEntrySubskillRecord,
  KbSearchHitRecord,
  KbSuggestionRecord,
  ListFlashcardsFilter,
  ListKbEntriesFilter,
  MessageRecord,
  MisconceptionRecord,
  RecordFlashcardReviewInput,
  SessionRecord,
  SkillingSnapshot,
  SubskillRecord,
  TopicRecord,
  UpdateFlashcardInput,
  UpdateSessionRecordInput,
  UpdateTopicRecordInput,
  UpsertKbEntryInput,
  UpsertKbSuggestionInput,
  UpsertMisconceptionInput,
  UpsertSubskillInput,
  WorkspaceOverviewCounts,
} from "./types.js";

const DELETE_CHUNK_SIZE = 500;
const INSERT_CHUNK_SIZE = 200;

export interface DsqlDataStoreOptions {
  pool: DsqlPoolLike;
  ownsPool?: boolean;
  txOptions?: DsqlTransactionOptions;
}

function isUniqueViolation(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  return (err as { code?: string }).code === "23505";
}

function buildSnippet(text: string): string {
  const normalized = text.replace(/\s+/g, " ").trim();
  return normalized.length > 200 ? `${normalized.slice(0, 197)}...` : normalized;
}

interface RawDsqlTopicRecordRow {
  id: string;
  slug: string;
  title: string;
  description: string;
  target_level: number;
  tutor_phase: TutorPhase;
  current_subskill_id: string | null;
  difficulty_bias: number;
  created_at: string;
  updated_at: string;
}

function mapDsqlTopicRecordRow(r: RawDsqlTopicRecordRow): TopicRecord {
  return {
    id: r.id,
    slug: r.slug,
    title: r.title,
    description: r.description,
    targetLevel: Number(r.target_level) === 5 ? 5 : 4,
    tutorPhase: r.tutor_phase,
    currentSubskillId: r.current_subskill_id,
    difficultyBias: Number(r.difficulty_bias ?? 0),
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

interface RawDsqlFlashcardRow {
  id: string;
  topic_id: string;
  subskill_id: string;
  source_session_id: string;
  card_type: CardType;
  front: string;
  back: string;
  status: CardStatus;
  fsrs_state: FsrsState;
  due_at: string;
  stability: number;
  difficulty: number;
  elapsed_days: number;
  scheduled_days: number;
  reps: number;
  lapses: number;
  consecutive_correct: number;
  last_review_at: string | null;
  created_at: string;
  updated_at: string;
}

function mapDsqlFlashcardRow(r: RawDsqlFlashcardRow): FlashcardRecord {
  return {
    id: r.id,
    topicId: r.topic_id,
    subskillId: r.subskill_id,
    sourceSessionId: r.source_session_id,
    cardType: r.card_type,
    front: r.front,
    back: r.back,
    status: r.status,
    fsrsState: r.fsrs_state,
    dueAt: r.due_at,
    stability: Number(r.stability),
    difficulty: Number(r.difficulty),
    elapsedDays: Number(r.elapsed_days),
    scheduledDays: Number(r.scheduled_days),
    reps: Number(r.reps),
    lapses: Number(r.lapses),
    consecutiveCorrect: Number(r.consecutive_correct),
    lastReviewAt: r.last_review_at,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

function mapDsqlMisconceptionRow(r: {
  id: string;
  topic_id: string;
  subskill_id: string;
  session_id: string;
  description: string;
  resolved: number;
  created_at: string;
  resolved_at: string | null;
}): MisconceptionRecord {
  return {
    id: r.id,
    topicId: r.topic_id,
    subskillId: r.subskill_id,
    sessionId: r.session_id,
    description: r.description,
    resolved: Number(r.resolved) === 1,
    createdAt: r.created_at,
    resolvedAt: r.resolved_at,
  };
}

function mapDsqlSessionRow(row: {
  id: string;
  topic_id: string;
  status: SessionStatus;
  focus_subskill_id: string | null;
  last_extracted_message_id: string | null;
  summary_markdown: string | null;
  started_at: string;
  closed_at: string | null;
}): SessionRecord {
  return {
    id: row.id,
    topicId: row.topic_id,
    status: row.status,
    focusSubskillId: row.focus_subskill_id,
    lastExtractedMessageId: row.last_extracted_message_id,
    summaryMarkdown: row.summary_markdown,
    startedAt: row.started_at,
    closedAt: row.closed_at,
  };
}

interface RawTopicSummaryRow {
  id: string;
  slug: string;
  title: string;
  description: string;
  target_level: number;
  tutor_phase: TutorPhase;
  subskill_count: number;
  mastered_subskill_count: number;
  migrated_subskill_count: number;
  due_card_count: number;
  owned_kb_entry_count: number;
  updated_at: string;
}

function mapTopicSummary(row: RawTopicSummaryRow): TopicSummary {
  return {
    id: row.id,
    slug: row.slug,
    title: row.title,
    description: row.description,
    targetLevel: Number(row.target_level),
    tutorPhase: row.tutor_phase,
    subskillCount: Number(row.subskill_count ?? 0),
    masteredSubskillCount: Number(row.mastered_subskill_count ?? 0),
    migratedSubskillCount: Number(row.migrated_subskill_count ?? 0),
    dueCardCount: Number(row.due_card_count ?? 0),
    ownedKbEntryCount: Number(row.owned_kb_entry_count ?? 0),
    updatedAt: row.updated_at,
  };
}

function mapSubskillRow(row: {
  id: string;
  topic_id: string;
  parent_subskill_id: string | null;
  sort_order: number;
  title: string;
  level: number;
  independent_checks: number;
  unprompted_recall_passed: number;
  kb_status: SubskillKbStatus;
  updated_at: string;
}): SubskillRecord {
  return {
    id: row.id,
    topicId: row.topic_id,
    parentSubskillId: row.parent_subskill_id,
    sortOrder: Number(row.sort_order),
    title: row.title,
    level: Number(row.level),
    independentChecks: Number(row.independent_checks),
    unpromptedRecallPassed: Number(row.unprompted_recall_passed) === 1,
    kbStatus: row.kb_status,
    updatedAt: row.updated_at,
  };
}

interface RawDsqlKbEntryRow {
  id: string;
  topic_id: string | null;
  entry_type: KbEntryType;
  subtype: KbEntrySubtype | null;
  slug: string;
  title: string;
  short_description: string;
  applies_to_json: string;
  body_json: string;
  search_text: string;
  status: KbEntryStatus;
  confidence: number;
  source_session_ids_json: string;
  source_card_ids_json: string;
  user_edited: number;
  last_synthesized_at: string | null;
  created_at: string;
  updated_at: string;
}

function mapDsqlKbEntryRow(row: RawDsqlKbEntryRow): KbEntryRecord {
  return {
    id: row.id,
    topicId: row.topic_id,
    entryType: row.entry_type,
    subtype: row.subtype,
    slug: row.slug,
    title: row.title,
    shortDescription: row.short_description,
    appliesToJson: row.applies_to_json,
    bodyJson: row.body_json,
    searchText: row.search_text,
    status: row.status,
    confidence: Number(row.confidence ?? 0.85),
    sourceSessionIdsJson: row.source_session_ids_json,
    sourceCardIdsJson: row.source_card_ids_json,
    userEdited: Number(row.user_edited) === 1,
    lastSynthesizedAt: row.last_synthesized_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapDsqlKbSuggestionRow(row: {
  id: string;
  topic_id: string;
  subskill_id: string | null;
  entry_type: KbEntryType;
  subtype: KbEntrySubtype | null;
  target_entry_id: string | null;
  proposed_title: string;
  rationale: string;
  status: KbSuggestionStatus;
  created_at: string;
  updated_at: string;
}): KbSuggestionRecord {
  return {
    id: row.id,
    topicId: row.topic_id,
    subskillId: row.subskill_id,
    entryType: row.entry_type,
    subtype: row.subtype,
    targetEntryId: row.target_entry_id,
    proposedTitle: row.proposed_title,
    rationale: row.rationale,
    status: row.status,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function parseAppliesToText(appliesToJson: string): string {
  try {
    const parsed: unknown = JSON.parse(appliesToJson);
    return Array.isArray(parsed)
      ? parsed.filter((x): x is string => typeof x === "string").join(" ")
      : "";
  } catch {
    return "";
  }
}

function computeKbEntryTokens(entry: {
  title: string;
  shortDescription: string;
  appliesToJson: string;
  searchText: string;
}) {
  return indexDocumentTokens({
    sectionTitle: entry.title,
    shortDescription: entry.shortDescription,
    appliesTo: parseAppliesToText(entry.appliesToJson),
    body: entry.searchText,
  });
}

const TOPIC_SUMMARY_SELECT = `
  SELECT
    t.id,
    t.slug,
    t.title,
    t.description,
    t.target_level,
    t.tutor_phase,
    t.updated_at,
    (
      SELECT COUNT(*)::int
      FROM subskills s
      WHERE s.topic_id = t.id
    ) AS subskill_count,
    (
      SELECT COUNT(*)::int
      FROM subskills s
      WHERE s.topic_id = t.id AND s.level >= t.target_level
    ) AS mastered_subskill_count,
    (
      SELECT COUNT(*)::int
      FROM subskills s
      WHERE s.topic_id = t.id AND s.kb_status = 'migrated'
    ) AS migrated_subskill_count,
    (
      SELECT COUNT(*)::int
      FROM flashcards f
      WHERE f.topic_id = t.id AND f.status = 'active' AND f.due_at <= $1
    ) AS due_card_count,
    (
      SELECT COUNT(*)::int
      FROM kb_entries e
      WHERE e.topic_id = t.id
    ) AS owned_kb_entry_count
  FROM topics t
`;

async function replaceEntrySearchTokens(
  client: DsqlTransactionClient,
  params: {
    entryId: string;
    entryType: KbEntryType;
    tokens: Array<{ token: string; score: number }>;
  }
): Promise<void> {
  await client.query("DELETE FROM kb_search_tokens WHERE entry_id = $1", [
    params.entryId,
  ]);
  if (params.tokens.length === 0) {
    return;
  }

  const values: unknown[] = [];
  const placeholders: string[] = [];
  let idx = 1;
  for (const item of params.tokens) {
    placeholders.push(
      `($${idx}, $${idx + 1}, $${idx + 2}, $${idx + 3})`
    );
    values.push(item.token, params.entryId, params.entryType, item.score);
    idx += 4;
  }

  await client.query(
    `INSERT INTO kb_search_tokens (token, entry_id, entry_type, score)
     VALUES ${placeholders.join(", ")}`,
    values
  );
}

export function createDsqlDataStore(options: DsqlDataStoreOptions): DataStore {
  const { pool, ownsPool = true } = options;

  const runTx = <T>(
    fn: (client: DsqlTransactionClient) => Promise<T>
  ): Promise<T> =>
    withDsqlTransaction(pool, fn, {
      ...options.txOptions,
      onRetry: (attempt, reason) => {
        recordDsqlOccRetry();
        options.txOptions?.onRetry?.(attempt, reason);
      },
    });

  async function deleteIdsInChunks(
    tableName: string,
    selectSql: string,
    selectParams: unknown[]
  ): Promise<number> {
    let totalDeleted = 0;
    while (true) {
      const res = await pool.query<{ id: string }>(
        `${selectSql} LIMIT ${DELETE_CHUNK_SIZE}`,
        selectParams
      );
      if (res.rows.length === 0) {
        break;
      }
      const ids = res.rows.map((r) => r.id);
      const deleted = await runTx(async (client) => {
        const delRes = await client.query(
          `DELETE FROM ${tableName} WHERE id = ANY($1)`,
          [ids]
        );
        return delRes.rowCount ?? ids.length;
      });
      totalDeleted += deleted;
      if (res.rows.length < DELETE_CHUNK_SIZE) {
        break;
      }
    }
    return totalDeleted;
  }

  async function updateColumnNullInChunks(
    tableName: string,
    columnName: string,
    whereSql: string,
    whereParams: unknown[]
  ): Promise<void> {
    while (true) {
      const res = await pool.query<{ id: string }>(
        `SELECT id FROM ${tableName} WHERE ${whereSql} LIMIT ${DELETE_CHUNK_SIZE}`,
        whereParams
      );
      if (res.rows.length === 0) {
        break;
      }
      const ids = res.rows.map((r) => r.id);
      await runTx(async (client) => {
        await client.query(
          `UPDATE ${tableName} SET ${columnName} = NULL WHERE id = ANY($1)`,
          [ids]
        );
      });
      if (res.rows.length < DELETE_CHUNK_SIZE) {
        break;
      }
    }
  }

  async function deleteTuplesInChunks(
    tableName: string,
    columns: string[],
    whereSql: string,
    params: unknown[]
  ): Promise<void> {
    const colsSql = columns.join(", ");
    while (true) {
      const res = await pool.query<Record<string, string>>(
        `SELECT ${colsSql} FROM ${tableName} WHERE ${whereSql} LIMIT ${DELETE_CHUNK_SIZE}`,
        params
      );
      if (res.rows.length === 0) {
        break;
      }
      const rows = res.rows;
      await runTx(async (client) => {
        const values: unknown[] = [];
        const tuples: string[] = [];
        let idx = 1;
        for (const row of rows) {
          const placeholders: string[] = [];
          for (const col of columns) {
            placeholders.push(`$${idx}`);
            values.push(row[col]);
            idx += 1;
          }
          tuples.push(`(${placeholders.join(", ")})`);
        }
        await client.query(
          `DELETE FROM ${tableName} WHERE (${colsSql}) IN (${tuples.join(", ")})`,
          values
        );
      });
      if (res.rows.length < DELETE_CHUNK_SIZE) {
        break;
      }
    }
  }

  async function deleteSearchTokensInChunks(
    whereSql: string,
    params: unknown[]
  ): Promise<void> {
    await deleteTuplesInChunks(
      "kb_search_tokens",
      ["token", "entry_id"],
      whereSql,
      params
    );
  }

  return {
    driver: "dsql",

    async ping(): Promise<void> {
      await pool.query("SELECT 1");
    },

    async close(): Promise<void> {
      if (ownsPool) {
        await pool.end();
      }
    },

    async getSettingsMap(): Promise<Map<string, string>> {
      const res = await pool.query<{ key: string; value_json: string }>(
        "SELECT key, value_json FROM app_settings"
      );
      const map = new Map<string, string>();
      for (const row of res.rows) {
        try {
          const parsed: unknown = JSON.parse(row.value_json);
          if (typeof parsed === "string") {
            map.set(row.key, parsed);
          }
        } catch {
          // Ignore malformed entries
        }
      }
      return map;
    },

    async applySettingsUpdates(
      updates: Array<{ key: string; value: string | null }>
    ): Promise<void> {
      if (updates.length === 0) return;
      const now = new Date().toISOString();
      await runTx(async (client) => {
        for (const item of updates) {
          if (item.value === null) {
            await client.query("DELETE FROM app_settings WHERE key = $1", [
              item.key,
            ]);
          } else {
            await client.query(
              `INSERT INTO app_settings (key, value_json, updated_at)
               VALUES ($1, $2, $3)
               ON CONFLICT (key) DO UPDATE SET
                 value_json = EXCLUDED.value_json,
                 updated_at = EXCLUDED.updated_at`,
              [item.key, JSON.stringify(item.value), now]
            );
          }
        }
      });
    },

    async getWorkspaceOverviewCounts(
      nowIso: string
    ): Promise<WorkspaceOverviewCounts> {
      const [topicRes, dueRes, cohortRes, kbRes, sugRes] = await Promise.all([
        pool.query<{ total: number; active: number; mastered: number }>(`
          SELECT
            COUNT(*)::int AS total,
            COALESCE(SUM(CASE WHEN tutor_phase != 'completed' THEN 1 ELSE 0 END), 0)::int AS active,
            COALESCE(SUM(CASE WHEN tutor_phase = 'completed' THEN 1 ELSE 0 END), 0)::int AS mastered
          FROM topics
        `),
        pool.query<{ count: number }>(
          `SELECT COUNT(*)::int AS count
           FROM flashcards
           WHERE status = 'active' AND due_at <= $1`,
          [nowIso]
        ),
        pool.query<{ count: number }>(
          `SELECT COUNT(*)::int AS count
           FROM subskills
           WHERE kb_status IN ('ready_to_migrate', 'update_pending')`
        ),
        pool.query<{ count: number }>(
          "SELECT COUNT(*)::int AS count FROM kb_entries"
        ),
        pool.query<{ count: number }>(
          "SELECT COUNT(*)::int AS count FROM kb_suggestions WHERE status = 'pending'"
        ),
      ]);

      const topicCounts = topicRes.rows[0];
      return {
        topicsCount: Number(topicCounts?.total ?? 0),
        activeTopicsCount: Number(topicCounts?.active ?? 0),
        masteredTopicsCount: Number(topicCounts?.mastered ?? 0),
        dueCardsCount: Number(dueRes.rows[0]?.count ?? 0),
        readyCohortsCount: Number(cohortRes.rows[0]?.count ?? 0),
        kbEntriesCount: Number(kbRes.rows[0]?.count ?? 0),
        pendingKbSuggestionsCount: Number(sugRes.rows[0]?.count ?? 0),
      };
    },

    async listTopics(limit = 50): Promise<TopicSummary[]> {
      const nowIso = new Date().toISOString();
      const res = await pool.query<RawTopicSummaryRow>(
        `${TOPIC_SUMMARY_SELECT} ORDER BY t.updated_at DESC LIMIT $2`,
        [nowIso, limit]
      );
      return res.rows.map(mapTopicSummary);
    },

    async getTopicById(id: string): Promise<TopicSummary | null> {
      const nowIso = new Date().toISOString();
      const res = await pool.query<RawTopicSummaryRow>(
        `${TOPIC_SUMMARY_SELECT} WHERE t.id = $2`,
        [nowIso, id]
      );
      const row = res.rows[0];
      return row ? mapTopicSummary(row) : null;
    },

    async getTopicRecordById(id: string): Promise<TopicRecord | null> {
      const res = await pool.query<RawDsqlTopicRecordRow>(
        "SELECT * FROM topics WHERE id = $1",
        [id]
      );
      return res.rows[0] ? mapDsqlTopicRecordRow(res.rows[0]) : null;
    },

    async getTopicRecordBySlug(slug: string): Promise<TopicRecord | null> {
      const res = await pool.query<RawDsqlTopicRecordRow>(
        "SELECT * FROM topics WHERE slug = $1",
        [slug]
      );
      return res.rows[0] ? mapDsqlTopicRecordRow(res.rows[0]) : null;
    },

    async createTopic(input: CreateTopicInput): Promise<TopicSummary> {
      const baseSlug = slugifyTitle(input.title);
      const targetLevel = input.targetLevel ?? 4;
      const description = input.description ?? "";
      const tutorPhase = input.tutorPhase ?? "diagnostic";

      for (let attempt = 0; attempt < 6; attempt += 1) {
        const id = randomUUID();
        const now = new Date().toISOString();
        try {
          const slug = await runTx(async (client) => {
            let candidate =
              attempt === 0
                ? baseSlug
                : `${baseSlug}-${randomUUID().slice(0, 8)}`;
            if (attempt === 0) {
              const existing = await client.query<{ slug: string }>(
                "SELECT slug FROM topics WHERE slug = $1",
                [baseSlug]
              );
              if (existing.rows.length > 0) {
                for (let i = 2; i < 1000; i += 1) {
                  const next = `${baseSlug}-${i}`;
                  const check = await client.query(
                    "SELECT 1 FROM topics WHERE slug = $1",
                    [next]
                  );
                  if (check.rows.length === 0) {
                    candidate = next;
                    break;
                  }
                }
              }
            }

            await client.query(
              `INSERT INTO topics (
                 id, slug, title, description, target_level, tutor_phase, created_at, updated_at
               ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
              [
                id,
                candidate,
                input.title,
                description,
                targetLevel,
                tutorPhase,
                now,
                now,
              ]
            );
            return candidate;
          });

          return {
            id,
            slug,
            title: input.title,
            description,
            targetLevel,
            tutorPhase,
            subskillCount: 0,
            masteredSubskillCount: 0,
            migratedSubskillCount: 0,
            dueCardCount: 0,
            ownedKbEntryCount: 0,
            updatedAt: now,
          };
        } catch (err) {
          if (isUniqueViolation(err) && attempt < 5) {
            continue;
          }
          throw err;
        }
      }

      throw new Error("Failed to allocate unique topic slug.");
    },

    async updateTopic(
      topicId: string,
      patch: UpdateTopicRecordInput
    ): Promise<TopicRecord | null> {
      return runTx(async (client) => {
        const existingRes = await client.query<RawDsqlTopicRecordRow>(
          "SELECT * FROM topics WHERE id = $1",
          [topicId]
        );
        const existing = existingRes.rows[0];
        if (!existing) return null;

        const now = new Date().toISOString();
        const title = patch.title ?? existing.title;
        const description = patch.description ?? existing.description;
        const targetLevel = patch.targetLevel ?? Number(existing.target_level);
        const tutorPhase = patch.tutorPhase ?? existing.tutor_phase;
        const currentSubskillId =
          patch.currentSubskillId !== undefined
            ? patch.currentSubskillId
            : existing.current_subskill_id;
        const difficultyBias =
          patch.difficultyBias ?? Number(existing.difficulty_bias ?? 0);

        await client.query(
          `UPDATE topics
           SET title = $1, description = $2, target_level = $3, tutor_phase = $4,
               current_subskill_id = $5, difficulty_bias = $6, updated_at = $7
           WHERE id = $8`,
          [
            title,
            description,
            targetLevel,
            tutorPhase,
            currentSubskillId,
            difficultyBias,
            now,
            topicId,
          ]
        );

        return mapDsqlTopicRecordRow({
          ...existing,
          title,
          description,
          target_level: targetLevel,
          tutor_phase: tutorPhase,
          current_subskill_id: currentSubskillId,
          difficulty_bias: difficultyBias,
          updated_at: now,
        });
      });
    },

    async deleteTopic(
      topicId: string,
      options: DeleteTopicOptions = {}
    ): Promise<boolean> {
      const existsRes = await pool.query<{ id: string }>(
        "SELECT id FROM topics WHERE id = $1",
        [topicId]
      );
      if (existsRes.rows.length === 0) {
        return false;
      }

      const deleteKbEntries = options.deleteKbEntries ?? false;
      if (deleteKbEntries) {
        // Delete topic-owned KB entries (leaving shared references/glossary intact).
        const topicEntryRes = await pool.query<{ id: string }>(
          "SELECT id FROM kb_entries WHERE topic_id = $1",
          [topicId]
        );
        const topicEntryIds = topicEntryRes.rows.map((r) => r.id);
        if (topicEntryIds.length > 0) {
          await deleteSearchTokensInChunks("entry_id = ANY($1)", [topicEntryIds]);
          await deleteIdsInChunks(
            "kb_entry_revisions",
            "SELECT id FROM kb_entry_revisions WHERE entry_id = ANY($1)",
            [topicEntryIds]
          );
          await deleteTuplesInChunks(
            "kb_entry_links",
            ["from_entry_id", "to_entry_id", "relation"],
            "from_entry_id = ANY($1) OR to_entry_id = ANY($1)",
            [topicEntryIds]
          );
          await updateColumnNullInChunks(
            "kb_suggestions",
            "target_entry_id",
            "target_entry_id = ANY($1)",
            [topicEntryIds]
          );
          await deleteIdsInChunks(
            "kb_entries",
            "SELECT id FROM kb_entries WHERE topic_id = $1",
            [topicId]
          );
        }
      }

      // Detach all subskill links belonging to this topic (including shared entries).
      await deleteTuplesInChunks(
        "kb_entry_subskills",
        ["entry_id", "subskill_id"],
        "topic_id = $1",
        [topicId]
      );
      await deleteIdsInChunks(
        "kb_suggestions",
        "SELECT id FROM kb_suggestions WHERE topic_id = $1",
        [topicId]
      );

      await deleteIdsInChunks(
        "card_reviews",
        "SELECT cr.id FROM card_reviews cr JOIN flashcards f ON f.id = cr.flashcard_id WHERE f.topic_id = $1",
        [topicId]
      );
      await deleteIdsInChunks(
        "flashcards",
        "SELECT id FROM flashcards WHERE topic_id = $1",
        [topicId]
      );
      await deleteIdsInChunks(
        "misconceptions",
        "SELECT id FROM misconceptions WHERE topic_id = $1",
        [topicId]
      );
      await deleteIdsInChunks(
        "messages",
        "SELECT m.id FROM messages m JOIN sessions s ON s.id = m.session_id WHERE s.topic_id = $1",
        [topicId]
      );
      await deleteIdsInChunks(
        "sessions",
        "SELECT id FROM sessions WHERE topic_id = $1",
        [topicId]
      );

      await updateColumnNullInChunks(
        "subskills",
        "parent_subskill_id",
        "topic_id = $1 AND parent_subskill_id IS NOT NULL",
        [topicId]
      );
      await deleteIdsInChunks(
        "subskills",
        "SELECT id FROM subskills WHERE topic_id = $1",
        [topicId]
      );

      // Detach last so a mid-way failure leaves entries attached to the topic.
      if (!deleteKbEntries) {
        await updateColumnNullInChunks(
          "kb_entries",
          "topic_id",
          "topic_id = $1",
          [topicId]
        );
      }

      const deletedTopic = await runTx(async (client) => {
        const res = await client.query("DELETE FROM topics WHERE id = $1", [
          topicId,
        ]);
        return (res.rowCount ?? 0) > 0;
      });
      return deletedTopic;
    },

    async upsertSubskills(
      topicId: string,
      subskills: UpsertSubskillInput[]
    ): Promise<SubskillRecord[]> {
      const now = new Date().toISOString();
      return runTx(async (client) => {
        const saved: SubskillRecord[] = [];
        for (const item of subskills) {
          const id = item.id ?? randomUUID();
          const level = item.level ?? 0;
          const checks = item.independentChecks ?? 0;
          const recall = item.unpromptedRecallPassed ?? false;
          const kbStatus = item.kbStatus ?? "locked";
          const parentId = item.parentSubskillId ?? null;

          await client.query(
            `INSERT INTO subskills (
               id, topic_id, parent_subskill_id, sort_order, title, level,
               independent_checks, unprompted_recall_passed, kb_status, updated_at
             ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
             ON CONFLICT (id) DO UPDATE SET
               parent_subskill_id = EXCLUDED.parent_subskill_id,
               sort_order = EXCLUDED.sort_order,
               title = EXCLUDED.title,
               level = EXCLUDED.level,
               independent_checks = EXCLUDED.independent_checks,
               unprompted_recall_passed = EXCLUDED.unprompted_recall_passed,
               kb_status = EXCLUDED.kb_status,
               updated_at = EXCLUDED.updated_at`,
            [
              id,
              topicId,
              parentId,
              item.sortOrder,
              item.title,
              level,
              checks,
              recall ? 1 : 0,
              kbStatus,
              now,
            ]
          );

          saved.push({
            id,
            topicId,
            parentSubskillId: parentId,
            sortOrder: item.sortOrder,
            title: item.title,
            level,
            independentChecks: checks,
            unpromptedRecallPassed: recall,
            kbStatus,
            updatedAt: now,
          });
        }
        return saved;
      });
    },

    async listSubskillsByTopic(topicId: string): Promise<SubskillRecord[]> {
      const res = await pool.query<Parameters<typeof mapSubskillRow>[0]>(
        "SELECT * FROM subskills WHERE topic_id = $1 ORDER BY sort_order ASC",
        [topicId]
      );
      return res.rows.map(mapSubskillRow);
    },

    async getSubskillById(subskillId: string): Promise<SubskillRecord | null> {
      const res = await pool.query<Parameters<typeof mapSubskillRow>[0]>(
        "SELECT * FROM subskills WHERE id = $1",
        [subskillId]
      );
      return res.rows[0] ? mapSubskillRow(res.rows[0]) : null;
    },

    async applySubskillCheck(
      input: ApplySubskillCheckInput
    ): Promise<SubskillRecord | null> {
      const now = new Date().toISOString();
      return runTx(async (client) => {
        const res = await client.query<Parameters<typeof mapSubskillRow>[0]>(
          "SELECT * FROM subskills WHERE id = $1",
          [input.subskillId]
        );
        const current = res.rows[0];
        if (!current) return null;

        const curLevel = Number(current.level);
        const curChecks = Number(current.independent_checks);
        const curRecall = Number(current.unprompted_recall_passed);

        const nextLevel = Math.max(0, Math.min(5, Math.round(input.newLevel)));
        let nextChecks = curChecks;
        let nextRecall = curRecall;

        if (nextLevel !== curLevel) {
          nextChecks = 0;
          nextRecall = 0;
        } else if (input.passed) {
          nextChecks = curChecks + 1;
          if (input.checkType === "unprompted_recall") {
            nextRecall = 1;
          }
        }

        const nextKbStatus: SubskillKbStatus =
          current.kb_status === "migrated" &&
          (nextLevel !== curLevel || !input.passed)
            ? "update_pending"
            : current.kb_status;

        await client.query(
          `UPDATE subskills
           SET level = $1, independent_checks = $2, unprompted_recall_passed = $3,
               kb_status = $4, updated_at = $5
           WHERE id = $6`,
          [
            nextLevel,
            nextChecks,
            nextRecall,
            nextKbStatus,
            now,
            input.subskillId,
          ]
        );

        return mapSubskillRow({
          ...current,
          level: nextLevel,
          independent_checks: nextChecks,
          unprompted_recall_passed: nextRecall,
          kb_status: nextKbStatus,
          updated_at: now,
        });
      });
    },

    async updateSubskillKbStatus(
      subskillId: string,
      kbStatus: SubskillKbStatus
    ): Promise<void> {
      const now = new Date().toISOString();
      await runTx(async (client) => {
        await client.query(
          "UPDATE subskills SET kb_status = $1, updated_at = $2 WHERE id = $3",
          [kbStatus, now, subskillId]
        );
      });
    },

    async deleteSubskill(subskillId: string): Promise<boolean> {
      const existsRes = await pool.query<{ id: string }>(
        "SELECT id FROM subskills WHERE id = $1",
        [subskillId]
      );
      if (existsRes.rows.length === 0) {
        return false;
      }

      await updateColumnNullInChunks(
        "subskills",
        "parent_subskill_id",
        "parent_subskill_id = $1",
        [subskillId]
      );
      await updateColumnNullInChunks(
        "sessions",
        "focus_subskill_id",
        "focus_subskill_id = $1",
        [subskillId]
      );
      await updateColumnNullInChunks(
        "messages",
        "subskill_id",
        "subskill_id = $1",
        [subskillId]
      );
      await deleteTuplesInChunks(
        "kb_entry_subskills",
        ["entry_id", "subskill_id"],
        "subskill_id = $1",
        [subskillId]
      );
      await updateColumnNullInChunks(
        "kb_suggestions",
        "subskill_id",
        "subskill_id = $1",
        [subskillId]
      );
      await updateColumnNullInChunks(
        "topics",
        "current_subskill_id",
        "current_subskill_id = $1",
        [subskillId]
      );

      await deleteIdsInChunks(
        "card_reviews",
        "SELECT cr.id FROM card_reviews cr JOIN flashcards f ON f.id = cr.flashcard_id WHERE f.subskill_id = $1",
        [subskillId]
      );
      await deleteIdsInChunks(
        "flashcards",
        "SELECT id FROM flashcards WHERE subskill_id = $1",
        [subskillId]
      );
      await deleteIdsInChunks(
        "misconceptions",
        "SELECT id FROM misconceptions WHERE subskill_id = $1",
        [subskillId]
      );

      return runTx(async (client) => {
        const res = await client.query(
          "DELETE FROM subskills WHERE id = $1",
          [subskillId]
        );
        return (res.rowCount ?? 0) > 0;
      });
    },

    async upsertMisconception(
      input: UpsertMisconceptionInput
    ): Promise<MisconceptionRecord> {
      const now = new Date().toISOString();
      const normalized = input.description.trim();
      return runTx(async (client) => {
        const res = await client.query<
          Parameters<typeof mapDsqlMisconceptionRow>[0]
        >(
          "SELECT * FROM misconceptions WHERE topic_id = $1 AND subskill_id = $2 AND resolved = 0 ORDER BY created_at DESC",
          [input.topicId, input.subskillId]
        );
        const exact = res.rows.find(
          (r) => r.description.trim().toLowerCase() === normalized.toLowerCase()
        );

        if (input.resolved) {
          const target = exact ?? res.rows[0];
          if (target) {
            await client.query(
              "UPDATE misconceptions SET resolved = 1, resolved_at = $1 WHERE id = $2",
              [now, target.id]
            );
            return mapDsqlMisconceptionRow({
              ...target,
              resolved: 1,
              resolved_at: now,
            });
          }
        } else if (exact) {
          return mapDsqlMisconceptionRow(exact);
        }

        const id = randomUUID();
        const resolvedFlag = input.resolved ? 1 : 0;
        const resolvedAt = input.resolved ? now : null;
        await client.query(
          `INSERT INTO misconceptions (
             id, topic_id, subskill_id, session_id, description, resolved, created_at, resolved_at
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
          [
            id,
            input.topicId,
            input.subskillId,
            input.sessionId,
            normalized,
            resolvedFlag,
            now,
            resolvedAt,
          ]
        );

        return {
          id,
          topicId: input.topicId,
          subskillId: input.subskillId,
          sessionId: input.sessionId,
          description: normalized,
          resolved: Boolean(input.resolved),
          createdAt: now,
          resolvedAt,
        };
      });
    },

    async listMisconceptionsByTopic(
      topicId: string
    ): Promise<MisconceptionRecord[]> {
      const res = await pool.query<
        Parameters<typeof mapDsqlMisconceptionRow>[0]
      >(
        "SELECT * FROM misconceptions WHERE topic_id = $1 ORDER BY resolved ASC, created_at DESC",
        [topicId]
      );
      return res.rows.map(mapDsqlMisconceptionRow);
    },

    async createSession(
      topicId: string,
      focusSubskillId: string | null = null
    ): Promise<SessionRecord> {
      const id = randomUUID();
      const startedAt = new Date().toISOString();
      await runTx(async (client) => {
        await client.query(
          `INSERT INTO sessions (id, topic_id, status, focus_subskill_id, started_at)
           VALUES ($1, $2, 'active', $3, $4)`,
          [id, topicId, focusSubskillId, startedAt]
        );
      });
      return {
        id,
        topicId,
        status: "active",
        focusSubskillId,
        lastExtractedMessageId: null,
        summaryMarkdown: null,
        startedAt,
        closedAt: null,
      };
    },

    async getSessionById(sessionId: string): Promise<SessionRecord | null> {
      const res = await pool.query<{
        id: string;
        topic_id: string;
        status: SessionStatus;
        focus_subskill_id: string | null;
        last_extracted_message_id: string | null;
        summary_markdown: string | null;
        started_at: string;
        closed_at: string | null;
      }>("SELECT * FROM sessions WHERE id = $1", [sessionId]);
      const row = res.rows[0];
      if (!row) return null;
      return mapDsqlSessionRow(row);
    },

    async listSessionsByTopic(topicId: string): Promise<SessionRecord[]> {
      const res = await pool.query<Parameters<typeof mapDsqlSessionRow>[0]>(
        "SELECT * FROM sessions WHERE topic_id = $1 ORDER BY started_at DESC",
        [topicId]
      );
      return res.rows.map(mapDsqlSessionRow);
    },

    async updateSession(
      sessionId: string,
      patch: UpdateSessionRecordInput
    ): Promise<SessionRecord | null> {
      return runTx(async (client) => {
        const existingRes = await client.query<
          Parameters<typeof mapDsqlSessionRow>[0]
        >("SELECT * FROM sessions WHERE id = $1", [sessionId]);
        const existing = existingRes.rows[0];
        if (!existing) return null;

        const status = patch.status ?? existing.status;
        const focusSubskillId =
          patch.focusSubskillId !== undefined
            ? patch.focusSubskillId
            : existing.focus_subskill_id;
        const lastExtractedMessageId =
          patch.lastExtractedMessageId !== undefined
            ? patch.lastExtractedMessageId
            : existing.last_extracted_message_id;
        const summaryMarkdown =
          patch.summaryMarkdown !== undefined
            ? patch.summaryMarkdown
            : existing.summary_markdown;
        const closedAt =
          patch.closedAt !== undefined ? patch.closedAt : existing.closed_at;

        await client.query(
          `UPDATE sessions
           SET status = $1, focus_subskill_id = $2, last_extracted_message_id = $3,
               summary_markdown = $4, closed_at = $5
           WHERE id = $6`,
          [
            status,
            focusSubskillId,
            lastExtractedMessageId,
            summaryMarkdown,
            closedAt,
            sessionId,
          ]
        );

        return {
          id: existing.id,
          topicId: existing.topic_id,
          status,
          focusSubskillId,
          lastExtractedMessageId,
          summaryMarkdown,
          startedAt: existing.started_at,
          closedAt,
        };
      });
    },

    async getOrCreateBookkeepingSession(topicId: string): Promise<SessionRecord> {
      const existingRes = await pool.query<
        Parameters<typeof mapDsqlSessionRow>[0]
      >(
        "SELECT * FROM sessions WHERE topic_id = $1 ORDER BY started_at DESC LIMIT 1",
        [topicId]
      );
      if (existingRes.rows[0]) {
        return mapDsqlSessionRow(existingRes.rows[0]);
      }

      const id = randomUUID();
      const now = new Date().toISOString();
      await runTx(async (client) => {
        await client.query(
          `INSERT INTO sessions (id, topic_id, status, started_at, closed_at)
           VALUES ($1, $2, 'closed', $3, $4)`,
          [id, topicId, now, now]
        );
      });
      return {
        id,
        topicId,
        status: "closed",
        focusSubskillId: null,
        lastExtractedMessageId: null,
        summaryMarkdown: null,
        startedAt: now,
        closedAt: now,
      };
    },

    async appendMessage(input: AppendMessageInput): Promise<MessageRecord> {
      const id = input.id ?? randomUUID();
      const createdAt = new Date().toISOString();

      for (let attempt = 0; attempt < 5; attempt += 1) {
        try {
          return await runTx(async (client) => {
            const seqRes = await client.query<{ next_seq: number }>(
              "SELECT (COALESCE(MAX(seq), 0)::int + 1) AS next_seq FROM messages WHERE session_id = $1",
              [input.sessionId]
            );
            const seq = Number(seqRes.rows[0]?.next_seq ?? 1);
            await client.query(
              `INSERT INTO messages (
                 id, session_id, seq, role, content, subskill_id, tutor_phase, metadata_json, created_at
               ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
              [
                id,
                input.sessionId,
                seq,
                input.role,
                input.content,
                input.subskillId ?? null,
                input.tutorPhase ?? null,
                input.metadataJson ?? null,
                createdAt,
              ]
            );
            return {
              id,
              sessionId: input.sessionId,
              seq,
              role: input.role,
              content: input.content,
              subskillId: input.subskillId ?? null,
              tutorPhase: input.tutorPhase ?? null,
              metadataJson: input.metadataJson ?? null,
              createdAt,
            };
          });
        } catch (err) {
          if (isUniqueViolation(err) && attempt < 4) {
            continue;
          }
          throw err;
        }
      }

      throw new Error("Failed to allocate unique message sequence.");
    },

    async listMessagesBySession(sessionId: string): Promise<MessageRecord[]> {
      const res = await pool.query<{
        id: string;
        session_id: string;
        seq: number;
        role: "user" | "assistant" | "system";
        content: string;
        subskill_id: string | null;
        tutor_phase: TutorPhase | null;
        metadata_json: string | null;
        created_at: string;
      }>("SELECT * FROM messages WHERE session_id = $1 ORDER BY seq ASC", [
        sessionId,
      ]);
      return res.rows.map((r) => ({
        id: r.id,
        sessionId: r.session_id,
        seq: Number(r.seq),
        role: r.role,
        content: r.content,
        subskillId: r.subskill_id,
        tutorPhase: r.tutor_phase,
        metadataJson: r.metadata_json,
        createdAt: r.created_at,
      }));
    },

    async listMessagesByTopic(
      topicId: string,
      limit = 80
    ): Promise<MessageRecord[]> {
      const res = await pool.query<{
        id: string;
        session_id: string;
        seq: number;
        role: "user" | "assistant" | "system";
        content: string;
        subskill_id: string | null;
        tutor_phase: TutorPhase | null;
        metadata_json: string | null;
        created_at: string;
      }>(
        `SELECT m.*
         FROM messages m
         JOIN sessions s ON s.id = m.session_id
         WHERE s.topic_id = $1
         ORDER BY m.created_at DESC, m.seq DESC
         LIMIT $2`,
        [topicId, limit]
      );
      return res.rows.reverse().map((r) => ({
        id: r.id,
        sessionId: r.session_id,
        seq: Number(r.seq),
        role: r.role,
        content: r.content,
        subskillId: r.subskill_id,
        tutorPhase: r.tutor_phase,
        metadataJson: r.metadata_json,
        createdAt: r.created_at,
      }));
    },

    async createFlashcards(
      cards: CreateFlashcardInput[]
    ): Promise<FlashcardRecord[]> {
      if (cards.length === 0) return [];
      const now = new Date().toISOString();
      return runTx(async (client) => {
        const created: FlashcardRecord[] = [];
        for (const card of cards) {
          const id = card.id ?? randomUUID();
          const status = card.status ?? "draft";
          const dueAt = card.dueAt ?? now;
          await client.query(
            `INSERT INTO flashcards (
               id, topic_id, subskill_id, source_session_id, card_type, front, back,
               status, fsrs_state, due_at, stability, difficulty, elapsed_days,
               scheduled_days, reps, lapses, consecutive_correct, last_review_at,
               created_at, updated_at
             ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'new', $9, 0, 0, 0, 0, 0, 0, 0, NULL, $10, $11)`,
            [
              id,
              card.topicId,
              card.subskillId,
              card.sourceSessionId,
              card.cardType,
              card.front,
              card.back,
              status,
              dueAt,
              now,
              now,
            ]
          );
          created.push({
            id,
            topicId: card.topicId,
            subskillId: card.subskillId,
            sourceSessionId: card.sourceSessionId,
            cardType: card.cardType,
            front: card.front,
            back: card.back,
            status,
            fsrsState: "new",
            dueAt,
            stability: 0,
            difficulty: 0,
            elapsedDays: 0,
            scheduledDays: 0,
            reps: 0,
            lapses: 0,
            consecutiveCorrect: 0,
            lastReviewAt: null,
            createdAt: now,
            updatedAt: now,
          });
        }
        return created;
      });
    },

    async deleteFlashcard(cardId: string): Promise<boolean> {
      return runTx(async (client) => {
        await client.query(
          "DELETE FROM card_reviews WHERE flashcard_id = $1",
          [cardId]
        );
        const res = await client.query(
          "DELETE FROM flashcards WHERE id = $1",
          [cardId]
        );
        return (res.rowCount ?? 0) > 0;
      });
    },

    async listFlashcards(
      filter: ListFlashcardsFilter = {}
    ): Promise<FlashcardWithContextRecord[]> {
      const clauses: string[] = [];
      const params: unknown[] = [];

      if (filter.topicId) {
        params.push(filter.topicId);
        clauses.push(`f.topic_id = $${params.length}`);
      }
      if (filter.subskillId) {
        params.push(filter.subskillId);
        clauses.push(`f.subskill_id = $${params.length}`);
      }
      if (filter.status && filter.status !== "all") {
        params.push(filter.status);
        clauses.push(`f.status = $${params.length}`);
      }
      if (filter.fsrsState) {
        params.push(filter.fsrsState);
        clauses.push(`f.fsrs_state = $${params.length}`);
      }
      if (filter.dueBeforeIso) {
        params.push(filter.dueBeforeIso);
        clauses.push(`f.due_at <= $${params.length}`);
      }
      if (filter.query?.trim()) {
        params.push(`%${filter.query.trim()}%`);
        const pIdx = params.length;
        clauses.push(
          `(f.front ILIKE $${pIdx} OR f.back ILIKE $${pIdx} OR s.title ILIKE $${pIdx} OR t.title ILIKE $${pIdx})`
        );
      }

      const whereSql =
        clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
      params.push(filter.limit ?? 200);
      const limitIdx = params.length;

      const res = await pool.query<
        RawDsqlFlashcardRow & {
          topic_title: string;
          topic_slug: string;
          subskill_title: string;
          subskill_level: number;
          subskill_kb_status: SubskillKbStatus;
        }
      >(
        `SELECT
           f.*,
           t.title AS topic_title,
           t.slug AS topic_slug,
           s.title AS subskill_title,
           s.level AS subskill_level,
           s.kb_status AS subskill_kb_status
         FROM flashcards f
         JOIN topics t ON t.id = f.topic_id
         JOIN subskills s ON s.id = f.subskill_id
         ${whereSql}
         ORDER BY f.due_at ASC, f.created_at DESC
         LIMIT $${limitIdx}`,
        params
      );

      return res.rows.map((r) => ({
        ...mapDsqlFlashcardRow(r),
        topicTitle: r.topic_title,
        topicSlug: r.topic_slug,
        subskillTitle: r.subskill_title,
        subskillLevel: Number(r.subskill_level),
        subskillKbStatus: r.subskill_kb_status,
      }));
    },

    async getFlashcardById(
      cardId: string
    ): Promise<FlashcardWithContextRecord | null> {
      const res = await pool.query<
        RawDsqlFlashcardRow & {
          topic_title: string;
          topic_slug: string;
          subskill_title: string;
          subskill_level: number;
          subskill_kb_status: SubskillKbStatus;
        }
      >(
        `SELECT
           f.*,
           t.title AS topic_title,
           t.slug AS topic_slug,
           s.title AS subskill_title,
           s.level AS subskill_level,
           s.kb_status AS subskill_kb_status
         FROM flashcards f
         JOIN topics t ON t.id = f.topic_id
         JOIN subskills s ON s.id = f.subskill_id
         WHERE f.id = $1`,
        [cardId]
      );
      const r = res.rows[0];
      if (!r) return null;
      return {
        ...mapDsqlFlashcardRow(r),
        topicTitle: r.topic_title,
        topicSlug: r.topic_slug,
        subskillTitle: r.subskill_title,
        subskillLevel: Number(r.subskill_level),
        subskillKbStatus: r.subskill_kb_status,
      };
    },

    async updateFlashcard(
      cardId: string,
      patch: UpdateFlashcardInput
    ): Promise<FlashcardRecord | null> {
      return runTx(async (client) => {
        const res = await client.query<RawDsqlFlashcardRow>(
          "SELECT * FROM flashcards WHERE id = $1",
          [cardId]
        );
        const existing = res.rows[0];
        if (!existing) return null;

        const now = new Date().toISOString();
        const subskillId = patch.subskillId ?? existing.subskill_id;
        const cardType = patch.cardType ?? existing.card_type;
        const front = patch.front ?? existing.front;
        const back = patch.back ?? existing.back;
        const status = patch.status ?? existing.status;

        await client.query(
          `UPDATE flashcards
           SET subskill_id = $1, card_type = $2, front = $3, back = $4, status = $5, updated_at = $6
           WHERE id = $7`,
          [subskillId, cardType, front, back, status, now, cardId]
        );

        return {
          ...mapDsqlFlashcardRow(existing),
          subskillId,
          cardType,
          front,
          back,
          status,
          updatedAt: now,
        };
      });
    },

    async activateSessionDraftCards(
      sessionId: string,
      topicId: string,
      cards: CommitSessionCardInput[]
    ): Promise<FlashcardRecord[]> {
      const now = new Date().toISOString();
      return runTx(async (client) => {
        const keepIds = new Set(
          cards.map((c) => c.id).filter((id): id is string => Boolean(id))
        );
        const draftRes = await client.query<{ id: string }>(
          "SELECT id FROM flashcards WHERE source_session_id = $1 AND status = 'draft'",
          [sessionId]
        );
        const dropIds = draftRes.rows
          .map((r) => r.id)
          .filter((id) => !keepIds.has(id));
        if (dropIds.length > 0) {
          await client.query("DELETE FROM flashcards WHERE id = ANY($1)", [
            dropIds,
          ]);
        }

        const touchedSubskills = new Set<string>();
        const committed: FlashcardRecord[] = [];

        for (const item of cards) {
          touchedSubskills.add(item.subskillId);
          if (item.id) {
            const upRes = await client.query(
              `UPDATE flashcards
               SET subskill_id = $1, card_type = $2, front = $3, back = $4,
                   status = 'active', due_at = $5, updated_at = $6
               WHERE id = $7 AND topic_id = $8`,
              [
                item.subskillId,
                item.cardType,
                item.front,
                item.back,
                now,
                now,
                item.id,
                topicId,
              ]
            );
            if ((upRes.rowCount ?? 0) > 0) {
              const selRes = await client.query<RawDsqlFlashcardRow>(
                "SELECT * FROM flashcards WHERE id = $1",
                [item.id]
              );
              if (selRes.rows[0]) {
                committed.push(mapDsqlFlashcardRow(selRes.rows[0]));
                continue;
              }
            }
          }

          const id = item.id ?? randomUUID();
          await client.query(
            `INSERT INTO flashcards (
               id, topic_id, subskill_id, source_session_id, card_type, front, back,
               status, fsrs_state, due_at, stability, difficulty, elapsed_days,
               scheduled_days, reps, lapses, consecutive_correct, last_review_at,
               created_at, updated_at
             ) VALUES ($1, $2, $3, $4, $5, $6, $7, 'active', 'new', $8, 0, 0, 0, 0, 0, 0, 0, NULL, $9, $10)`,
            [
              id,
              topicId,
              item.subskillId,
              sessionId,
              item.cardType,
              item.front,
              item.back,
              now,
              now,
              now,
            ]
          );
          committed.push({
            id,
            topicId,
            subskillId: item.subskillId,
            sourceSessionId: sessionId,
            cardType: item.cardType,
            front: item.front,
            back: item.back,
            status: "active",
            fsrsState: "new",
            dueAt: now,
            stability: 0,
            difficulty: 0,
            elapsedDays: 0,
            scheduledDays: 0,
            reps: 0,
            lapses: 0,
            consecutiveCorrect: 0,
            lastReviewAt: null,
            createdAt: now,
            updatedAt: now,
          });
        }

        const subskillIds = Array.from(touchedSubskills);
        if (subskillIds.length > 0) {
          await client.query(
            `UPDATE subskills
             SET kb_status = 'update_pending', updated_at = $1
             WHERE id = ANY($2) AND kb_status = 'migrated'`,
            [now, subskillIds]
          );
        }

        return committed;
      });
    },

    async recordFlashcardReview(
      input: RecordFlashcardReviewInput
    ): Promise<{ card: FlashcardRecord; review: CardReviewRecord } | null> {
      const reviewId = randomUUID();
      return runTx(async (client) => {
        const existingRes = await client.query<RawDsqlFlashcardRow>(
          "SELECT * FROM flashcards WHERE id = $1",
          [input.flashcardId]
        );
        const existing = existingRes.rows[0];
        if (!existing) return null;

        await client.query(
          `UPDATE flashcards
           SET fsrs_state = $1, due_at = $2, stability = $3, difficulty = $4,
               elapsed_days = $5, scheduled_days = $6, reps = $7, lapses = $8,
               consecutive_correct = $9, last_review_at = $10, updated_at = $11
           WHERE id = $12`,
          [
            input.stateAfter,
            input.dueAt,
            input.stabilityAfter,
            input.difficultyAfter,
            input.elapsedDays,
            input.scheduledDays,
            input.reps,
            input.lapses,
            input.consecutiveCorrect,
            input.reviewedAt,
            input.reviewedAt,
            input.flashcardId,
          ]
        );

        await client.query(
          `INSERT INTO card_reviews (
             id, flashcard_id, rating, elapsed_ms, state_before, state_after,
             stability_after, difficulty_after, reviewed_at
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
          [
            reviewId,
            input.flashcardId,
            input.rating,
            input.elapsedMs ?? null,
            input.stateBefore,
            input.stateAfter,
            input.stabilityAfter,
            input.difficultyAfter,
            input.reviewedAt,
          ]
        );

        return {
          card: {
            ...mapDsqlFlashcardRow(existing),
            fsrsState: input.stateAfter,
            dueAt: input.dueAt,
            stability: input.stabilityAfter,
            difficulty: input.difficultyAfter,
            elapsedDays: input.elapsedDays,
            scheduledDays: input.scheduledDays,
            reps: input.reps,
            lapses: input.lapses,
            consecutiveCorrect: input.consecutiveCorrect,
            lastReviewAt: input.reviewedAt,
            updatedAt: input.reviewedAt,
          },
          review: {
            id: reviewId,
            flashcardId: input.flashcardId,
            rating: input.rating,
            elapsedMs: input.elapsedMs ?? null,
            stateBefore: input.stateBefore,
            stateAfter: input.stateAfter,
            stabilityAfter: input.stabilityAfter,
            difficultyAfter: input.difficultyAfter,
            reviewedAt: input.reviewedAt,
          },
        };
      });
    },

    async listCohortMetrics(topicId?: string): Promise<CohortMetricRecord[]> {
      const subRes = await pool.query<
        Parameters<typeof mapSubskillRow>[0] & {
          topic_title: string;
          topic_slug: string;
          target_level: number;
          topic_updated_at: string;
        }
      >(
        topicId
          ? `SELECT s.*, t.title AS topic_title, t.slug AS topic_slug, t.target_level, t.updated_at AS topic_updated_at
             FROM subskills s
             JOIN topics t ON t.id = s.topic_id
             WHERE s.topic_id = $1
             ORDER BY s.sort_order ASC`
          : `SELECT s.*, t.title AS topic_title, t.slug AS topic_slug, t.target_level, t.updated_at AS topic_updated_at
             FROM subskills s
             JOIN topics t ON t.id = s.topic_id
             ORDER BY t.updated_at DESC, s.sort_order ASC`,
        topicId ? [topicId] : []
      );
      if (subRes.rows.length === 0) return [];

      const [cardsRes, turnsRes, entrySubRes, sugRes] = await Promise.all([
        pool.query<RawDsqlFlashcardRow>(
          topicId
            ? "SELECT * FROM flashcards WHERE topic_id = $1 AND status = 'active'"
            : "SELECT * FROM flashcards WHERE status = 'active'",
          topicId ? [topicId] : []
        ),
        pool.query<{ subskill_id: string; cnt: number }>(
          topicId
            ? `SELECT m.subskill_id, COUNT(*)::int AS cnt
               FROM messages m
               JOIN sessions s ON s.id = m.session_id
               WHERE s.topic_id = $1 AND m.subskill_id IS NOT NULL
               GROUP BY m.subskill_id`
            : `SELECT m.subskill_id, COUNT(*)::int AS cnt
               FROM messages m
               WHERE m.subskill_id IS NOT NULL
               GROUP BY m.subskill_id`,
          topicId ? [topicId] : []
        ),
        pool.query<{ subskill_id: string; cnt: number }>(
          topicId
            ? `SELECT subskill_id, COUNT(DISTINCT entry_id)::int AS cnt
               FROM kb_entry_subskills
               WHERE topic_id = $1
               GROUP BY subskill_id`
            : `SELECT subskill_id, COUNT(DISTINCT entry_id)::int AS cnt
               FROM kb_entry_subskills
               GROUP BY subskill_id`,
          topicId ? [topicId] : []
        ),
        pool.query<{ subskill_id: string; cnt: number }>(
          topicId
            ? `SELECT subskill_id, COUNT(*)::int AS cnt
               FROM kb_suggestions
               WHERE topic_id = $1 AND status = 'pending' AND subskill_id IS NOT NULL
               GROUP BY subskill_id`
            : `SELECT subskill_id, COUNT(*)::int AS cnt
               FROM kb_suggestions
               WHERE status = 'pending' AND subskill_id IS NOT NULL
               GROUP BY subskill_id`,
          topicId ? [topicId] : []
        ),
      ]);

      const cardsBySubskill = new Map<string, FlashcardRecord[]>();
      for (const row of cardsRes.rows) {
        const list = cardsBySubskill.get(row.subskill_id) ?? [];
        list.push(mapDsqlFlashcardRow(row));
        cardsBySubskill.set(row.subskill_id, list);
      }
      const turnsBySubskill = new Map(
        turnsRes.rows.map((r) => [r.subskill_id, Number(r.cnt ?? 0)])
      );
      const entriesBySubskill = new Map(
        entrySubRes.rows.map((r) => [r.subskill_id, Number(r.cnt ?? 0)])
      );
      const suggestionsBySubskill = new Map(
        sugRes.rows.map((r) => [r.subskill_id, Number(r.cnt ?? 0)])
      );

      return subRes.rows.map((s) => {
        const mapped = mapSubskillRow(s);
        return {
          topicId: mapped.topicId,
          topicTitle: s.topic_title,
          topicSlug: s.topic_slug,
          subskillId: mapped.id,
          subskillTitle: mapped.title,
          sortOrder: mapped.sortOrder,
          level: mapped.level,
          targetLevel: Number(s.target_level),
          kbStatus: mapped.kbStatus,
          turnCount: turnsBySubskill.get(mapped.id) ?? 0,
          kbEntryCount: entriesBySubskill.get(mapped.id) ?? 0,
          pendingSuggestionCount: suggestionsBySubskill.get(mapped.id) ?? 0,
          activeCards: cardsBySubskill.get(mapped.id) ?? [],
        };
      });
    },

    async upsertKbEntry(input: UpsertKbEntryInput): Promise<KbEntryRecord> {
      const now = new Date().toISOString();
      const baseSlug = slugifyTitle(input.slug ?? input.title);

      for (let attempt = 0; attempt < 5; attempt += 1) {
        const candidateSlug =
          attempt === 0 ? baseSlug : `${baseSlug}-${randomUUID().slice(0, 6)}`;
        try {
          return await runTx(async (client) => {
            const existing = input.id
              ? (
                  await client.query<RawDsqlKbEntryRow>(
                    "SELECT * FROM kb_entries WHERE id = $1",
                    [input.id]
                  )
                ).rows[0]
              : undefined;

            const entryId = existing?.id ?? input.id ?? randomUUID();
            const slug =
              existing && !input.slug && attempt === 0
                ? existing.slug
                : candidateSlug;

            const topicId =
              input.topicId !== undefined
                ? input.topicId
                : existing?.topic_id ?? null;
            const subtype =
              input.subtype !== undefined
                ? input.subtype
                : existing?.subtype ?? null;
            const appliesToJson =
              input.appliesToJson ?? existing?.applies_to_json ?? "[]";
            const status = input.status ?? existing?.status ?? "published";
            const confidence =
              input.confidence ??
              (existing ? Number(existing.confidence) : 0.85);
            const sourceSessionIdsJson =
              input.sourceSessionIdsJson ??
              existing?.source_session_ids_json ??
              "[]";
            const sourceCardIdsJson =
              input.sourceCardIdsJson ??
              existing?.source_card_ids_json ??
              "[]";
            const userEdited =
              input.userEdited !== undefined
                ? input.userEdited
                : existing
                  ? Number(existing.user_edited) === 1
                  : false;
            const lastSynthesizedAt =
              input.lastSynthesizedAt !== undefined
                ? input.lastSynthesizedAt
                : existing?.last_synthesized_at ?? now;

            if (existing) {
              await client.query(
                `INSERT INTO kb_entry_revisions (
                   id, entry_id, trigger_type, change_summary, snapshot_title,
                   snapshot_short_description, snapshot_body_json, created_at
                 ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
                [
                  randomUUID(),
                  existing.id,
                  input.revisionTrigger ??
                    (userEdited ? "user_edit" : "ai_merge"),
                  input.changeSummary ?? "KB entry regenerated",
                  existing.title,
                  existing.short_description,
                  existing.body_json,
                  now,
                ]
              );

              await client.query(
                `UPDATE kb_entries
                 SET topic_id = $1, entry_type = $2, subtype = $3, slug = $4,
                     title = $5, short_description = $6, applies_to_json = $7,
                     body_json = $8, search_text = $9, status = $10,
                     confidence = $11, source_session_ids_json = $12,
                     source_card_ids_json = $13, user_edited = $14,
                     last_synthesized_at = $15, updated_at = $16
                 WHERE id = $17`,
                [
                  topicId,
                  input.entryType,
                  subtype,
                  slug,
                  input.title,
                  input.shortDescription,
                  appliesToJson,
                  input.bodyJson,
                  input.searchText,
                  status,
                  confidence,
                  sourceSessionIdsJson,
                  sourceCardIdsJson,
                  userEdited ? 1 : 0,
                  lastSynthesizedAt,
                  now,
                  existing.id,
                ]
              );
            } else {
              await client.query(
                `INSERT INTO kb_entries (
                   id, topic_id, entry_type, subtype, slug, title,
                   short_description, applies_to_json, body_json, search_text,
                   status, confidence, source_session_ids_json,
                   source_card_ids_json, user_edited, last_synthesized_at,
                   created_at, updated_at
                 ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18)`,
                [
                  entryId,
                  topicId,
                  input.entryType,
                  subtype,
                  slug,
                  input.title,
                  input.shortDescription,
                  appliesToJson,
                  input.bodyJson,
                  input.searchText,
                  status,
                  confidence,
                  sourceSessionIdsJson,
                  sourceCardIdsJson,
                  userEdited ? 1 : 0,
                  lastSynthesizedAt,
                  now,
                  now,
                ]
              );
            }

            if (input.subskillLinks) {
              if (!input.mergeSubskillLinks) {
                await client.query(
                  "DELETE FROM kb_entry_subskills WHERE entry_id = $1",
                  [entryId]
                );
              }
              for (const link of input.subskillLinks) {
                await client.query(
                  `INSERT INTO kb_entry_subskills (entry_id, subskill_id, topic_id, sort_order)
                   VALUES ($1, $2, $3, $4)
                   ON CONFLICT (entry_id, subskill_id) DO UPDATE SET
                     topic_id = EXCLUDED.topic_id,
                     sort_order = EXCLUDED.sort_order`,
                  [entryId, link.subskillId, link.topicId, link.sortOrder ?? 0]
                );
              }
            }

            if (input.outgoingLinks) {
              await client.query(
                "DELETE FROM kb_entry_links WHERE from_entry_id = $1",
                [entryId]
              );
              for (const link of input.outgoingLinks) {
                if (link.toEntryId !== entryId) {
                  await client.query(
                    `INSERT INTO kb_entry_links (from_entry_id, to_entry_id, relation)
                     VALUES ($1, $2, $3)
                     ON CONFLICT (from_entry_id, to_entry_id, relation) DO NOTHING`,
                    [entryId, link.toEntryId, link.relation]
                  );
                }
              }
            }

            const saved: KbEntryRecord = {
              id: entryId,
              topicId,
              entryType: input.entryType,
              subtype,
              slug,
              title: input.title,
              shortDescription: input.shortDescription,
              appliesToJson,
              bodyJson: input.bodyJson,
              searchText: input.searchText,
              status,
              confidence,
              sourceSessionIdsJson,
              sourceCardIdsJson,
              userEdited,
              lastSynthesizedAt,
              createdAt: existing?.created_at ?? now,
              updatedAt: now,
            };

            await replaceEntrySearchTokens(client, {
              entryId: saved.id,
              entryType: saved.entryType,
              tokens: computeKbEntryTokens(saved),
            });

            return saved;
          });
        } catch (err) {
          if (isUniqueViolation(err) && attempt < 4) {
            continue;
          }
          throw err;
        }
      }
      throw new Error("Could not assign unique slug for KB entry.");
    },

    async listKbEntries(
      filter: ListKbEntriesFilter = {}
    ): Promise<KbEntryRecord[]> {
      const clauses: string[] = [];
      const params: unknown[] = [];
      if (filter.entryType) {
        params.push(filter.entryType);
        clauses.push(`e.entry_type = $${params.length}`);
      }
      if (filter.status) {
        params.push(filter.status);
        clauses.push(`e.status = $${params.length}`);
      }
      if (filter.topicId) {
        params.push(filter.topicId);
        const idx = params.length;
        clauses.push(
          `(e.topic_id = $${idx} OR EXISTS (SELECT 1 FROM kb_entry_subskills ks WHERE ks.entry_id = e.id AND ks.topic_id = $${idx}))`
        );
      }
      if (filter.subskillId) {
        params.push(filter.subskillId);
        clauses.push(
          `EXISTS (SELECT 1 FROM kb_entry_subskills ks2 WHERE ks2.entry_id = e.id AND ks2.subskill_id = $${params.length})`
        );
      }
      const whereSql =
        clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
      params.push(filter.limit ?? 200);
      const res = await pool.query<RawDsqlKbEntryRow>(
        `SELECT e.* FROM kb_entries e ${whereSql} ORDER BY e.updated_at DESC LIMIT $${params.length}`,
        params
      );
      return res.rows.map(mapDsqlKbEntryRow);
    },

    async getKbEntryById(id: string): Promise<KbEntryRecord | null> {
      const res = await pool.query<RawDsqlKbEntryRow>(
        "SELECT * FROM kb_entries WHERE id = $1",
        [id]
      );
      return res.rows[0] ? mapDsqlKbEntryRow(res.rows[0]) : null;
    },

    async getKbEntryBySlug(slug: string): Promise<KbEntryRecord | null> {
      const res = await pool.query<RawDsqlKbEntryRow>(
        "SELECT * FROM kb_entries WHERE slug = $1",
        [slug]
      );
      return res.rows[0] ? mapDsqlKbEntryRow(res.rows[0]) : null;
    },

    async deleteKbEntry(entryId: string): Promise<boolean> {
      const existsRes = await pool.query<{ id: string }>(
        "SELECT id FROM kb_entries WHERE id = $1",
        [entryId]
      );
      if (existsRes.rows.length === 0) {
        return false;
      }

      await deleteSearchTokensInChunks("entry_id = $1", [entryId]);
      await deleteIdsInChunks(
        "kb_entry_revisions",
        "SELECT id FROM kb_entry_revisions WHERE entry_id = $1",
        [entryId]
      );
      await deleteTuplesInChunks(
        "kb_entry_links",
        ["from_entry_id", "to_entry_id", "relation"],
        "from_entry_id = $1 OR to_entry_id = $1",
        [entryId]
      );
      await deleteTuplesInChunks(
        "kb_entry_subskills",
        ["entry_id", "subskill_id"],
        "entry_id = $1",
        [entryId]
      );
      await updateColumnNullInChunks(
        "kb_suggestions",
        "target_entry_id",
        "target_entry_id = $1",
        [entryId]
      );

      return runTx(async (client) => {
        const res = await client.query(
          "DELETE FROM kb_entries WHERE id = $1",
          [entryId]
        );
        return (res.rowCount ?? 0) > 0;
      });
    },

    async listKbEntrySubskills(
      filter: { entryId?: string; topicId?: string; subskillId?: string } = {}
    ): Promise<KbEntrySubskillRecord[]> {
      const clauses: string[] = [];
      const params: unknown[] = [];
      if (filter.entryId) {
        params.push(filter.entryId);
        clauses.push(`entry_id = $${params.length}`);
      }
      if (filter.topicId) {
        params.push(filter.topicId);
        clauses.push(`topic_id = $${params.length}`);
      }
      if (filter.subskillId) {
        params.push(filter.subskillId);
        clauses.push(`subskill_id = $${params.length}`);
      }
      const whereSql =
        clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
      const res = await pool.query<{
        entry_id: string;
        subskill_id: string;
        topic_id: string;
        sort_order: number;
      }>(
        `SELECT * FROM kb_entry_subskills ${whereSql} ORDER BY sort_order ASC`,
        params
      );
      return res.rows.map((r) => ({
        entryId: r.entry_id,
        subskillId: r.subskill_id,
        topicId: r.topic_id,
        sortOrder: Number(r.sort_order),
      }));
    },

    async listKbEntryLinks(entryId: string): Promise<KbEntryLinkRecord[]> {
      const res = await pool.query<{
        from_entry_id: string;
        to_entry_id: string;
        relation: KbLinkRelation;
      }>(
        "SELECT * FROM kb_entry_links WHERE from_entry_id = $1 OR to_entry_id = $1",
        [entryId]
      );
      return res.rows.map((r) => ({
        fromEntryId: r.from_entry_id,
        toEntryId: r.to_entry_id,
        relation: r.relation,
      }));
    },

    async upsertKbSuggestions(
      inputs: UpsertKbSuggestionInput[]
    ): Promise<KbSuggestionRecord[]> {
      const first = inputs[0];
      if (!first) return [];
      const now = new Date().toISOString();
      return runTx(async (client) => {
        const existingRes = await client.query<
          Parameters<typeof mapDsqlKbSuggestionRow>[0]
        >(
          "SELECT * FROM kb_suggestions WHERE topic_id = $1 AND status = 'pending'",
          [first.topicId]
        );
        const existingPending = [...existingRes.rows];
        const created: KbSuggestionRecord[] = [];

        for (const item of inputs) {
          const titleKey = item.proposedTitle.trim().toLowerCase();
          const duplicate = existingPending.find(
            (e) =>
              e.topic_id === item.topicId &&
              e.entry_type === item.entryType &&
              e.proposed_title.trim().toLowerCase() === titleKey
          );
          if (duplicate) continue;

          const id = randomUUID();
          await client.query(
            `INSERT INTO kb_suggestions (
               id, topic_id, subskill_id, entry_type, subtype, target_entry_id,
               proposed_title, rationale, status, created_at, updated_at
             ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'pending', $9, $10)`,
            [
              id,
              item.topicId,
              item.subskillId ?? null,
              item.entryType,
              item.subtype ?? null,
              item.targetEntryId ?? null,
              item.proposedTitle.trim(),
              item.rationale.trim(),
              now,
              now,
            ]
          );
          const rec: KbSuggestionRecord = {
            id,
            topicId: item.topicId,
            subskillId: item.subskillId ?? null,
            entryType: item.entryType,
            subtype: item.subtype ?? null,
            targetEntryId: item.targetEntryId ?? null,
            proposedTitle: item.proposedTitle.trim(),
            rationale: item.rationale.trim(),
            status: "pending",
            createdAt: now,
            updatedAt: now,
          };
          existingPending.push({
            id: rec.id,
            topic_id: rec.topicId,
            subskill_id: rec.subskillId,
            entry_type: rec.entryType,
            subtype: rec.subtype,
            target_entry_id: rec.targetEntryId,
            proposed_title: rec.proposedTitle,
            rationale: rec.rationale,
            status: rec.status,
            created_at: rec.createdAt,
            updated_at: rec.updatedAt,
          });
          created.push(rec);
        }
        return created;
      });
    },

    async listKbSuggestions(
      filter: {
        topicId?: string;
        subskillId?: string;
        status?: KbSuggestionStatus;
      } = {}
    ): Promise<KbSuggestionRecord[]> {
      const clauses: string[] = [];
      const params: unknown[] = [];
      if (filter.topicId) {
        params.push(filter.topicId);
        clauses.push(`topic_id = $${params.length}`);
      }
      if (filter.subskillId) {
        params.push(filter.subskillId);
        clauses.push(`subskill_id = $${params.length}`);
      }
      if (filter.status) {
        params.push(filter.status);
        clauses.push(`status = $${params.length}`);
      }
      const whereSql =
        clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
      const res = await pool.query<Parameters<typeof mapDsqlKbSuggestionRow>[0]>(
        `SELECT * FROM kb_suggestions ${whereSql} ORDER BY created_at DESC LIMIT 200`,
        params
      );
      return res.rows.map(mapDsqlKbSuggestionRow);
    },

    async getKbSuggestionById(id: string): Promise<KbSuggestionRecord | null> {
      const res = await pool.query<Parameters<typeof mapDsqlKbSuggestionRow>[0]>(
        "SELECT * FROM kb_suggestions WHERE id = $1",
        [id]
      );
      return res.rows[0] ? mapDsqlKbSuggestionRow(res.rows[0]) : null;
    },

    async updateKbSuggestionStatus(
      id: string,
      status: KbSuggestionStatus,
      targetEntryId?: string | null
    ): Promise<KbSuggestionRecord | null> {
      const now = new Date().toISOString();
      return runTx(async (client) => {
        if (targetEntryId !== undefined) {
          await client.query(
            "UPDATE kb_suggestions SET status = $1, target_entry_id = $2, updated_at = $3 WHERE id = $4",
            [status, targetEntryId, now, id]
          );
        } else {
          await client.query(
            "UPDATE kb_suggestions SET status = $1, updated_at = $2 WHERE id = $3",
            [status, now, id]
          );
        }
        const res = await client.query<
          Parameters<typeof mapDsqlKbSuggestionRow>[0]
        >("SELECT * FROM kb_suggestions WHERE id = $1", [id]);
        return res.rows[0] ? mapDsqlKbSuggestionRow(res.rows[0]) : null;
      });
    },

    async searchKbEntries(
      query: string,
      options: { entryType?: KbEntryType; topicId?: string; limit?: number } = {}
    ): Promise<KbSearchHitRecord[]> {
      const limit = options.limit ?? 20;
      const parsed = parseSearchQuery(query);
      if (!parsed.raw.trim()) {
        return [];
      }

      const buildScope = (params: unknown[]): string => {
        const clauses: string[] = [];
        if (options.entryType) {
          params.push(options.entryType);
          clauses.push(`e.entry_type = $${params.length}`);
        }
        if (options.topicId) {
          params.push(options.topicId);
          const idx = params.length;
          clauses.push(
            `(e.topic_id = $${idx} OR EXISTS (SELECT 1 FROM kb_entry_subskills ks WHERE ks.entry_id = e.id AND ks.topic_id = $${idx}))`
          );
        }
        return clauses.length > 0 ? `AND ${clauses.join(" AND ")}` : "";
      };

      if (parsed.isSymbolOnly) {
        const params: unknown[] = [parsed.escapedLikePattern];
        const scopeSql = buildScope(params);
        params.push(limit);
        const res = await pool.query<{
          entry_id: string;
          entry_type: KbEntryType;
          subtype: KbEntrySubtype | null;
          slug: string;
          title: string;
          short_description: string;
          topic_id: string | null;
          search_text: string;
        }>(
          `SELECT e.id AS entry_id, e.entry_type, e.subtype, e.slug, e.title,
                  e.short_description, e.topic_id, e.search_text
           FROM kb_entries e
           WHERE (e.title ILIKE $1 ESCAPE '\\'
              OR e.short_description ILIKE $1 ESCAPE '\\'
              OR e.applies_to_json ILIKE $1 ESCAPE '\\'
              OR e.search_text ILIKE $1 ESCAPE '\\')
             ${scopeSql}
           ORDER BY e.updated_at DESC
           LIMIT $${params.length}`,
          params
        );
        return res.rows.map((row) => ({
          entryId: row.entry_id,
          entryType: row.entry_type,
          subtype: row.subtype,
          slug: row.slug,
          title: row.title,
          shortDescription: row.short_description,
          topicId: row.topic_id,
          snippet: buildSnippet(row.short_description || row.search_text),
          score: 1,
        }));
      }

      const conditions: string[] = [];
      const params: unknown[] = [];

      if (parsed.exactTokens.length > 0) {
        params.push(parsed.exactTokens);
        conditions.push(`st.token = ANY($${params.length})`);
      }

      if (parsed.trailingPrefix) {
        const lowerIdx = params.length + 1;
        const upperIdx = params.length + 2;
        params.push(parsed.trailingPrefix.lower, parsed.trailingPrefix.upper);
        conditions.push(
          `(st.token >= $${lowerIdx} AND st.token < $${upperIdx})`
        );
      }

      if (conditions.length === 0) {
        return [];
      }

      const scopeSql = buildScope(params);
      params.push(limit);
      const limitIdx = params.length;

      const res = await pool.query<{
        entry_id: string;
        entry_type: KbEntryType;
        subtype: KbEntrySubtype | null;
        slug: string;
        title: string;
        short_description: string;
        topic_id: string | null;
        search_text: string;
        rank_score: number;
      }>(
        `SELECT
           e.id AS entry_id,
           e.entry_type,
           e.subtype,
           e.slug,
           e.title,
           e.short_description,
           e.topic_id,
           e.search_text,
           (SUM(st.score) * (1.0 + 0.25 * COUNT(DISTINCT st.token)::int)) AS rank_score
         FROM kb_search_tokens st
         JOIN kb_entries e ON e.id = st.entry_id
         WHERE (${conditions.join(" OR ")})
           ${scopeSql}
         GROUP BY e.id, e.entry_type, e.subtype, e.slug, e.title,
                  e.short_description, e.topic_id, e.search_text
         ORDER BY rank_score DESC
         LIMIT $${limitIdx}`,
        params
      );

      return res.rows.map((row) => ({
        entryId: row.entry_id,
        entryType: row.entry_type,
        subtype: row.subtype,
        slug: row.slug,
        title: row.title,
        shortDescription: row.short_description,
        topicId: row.topic_id,
        snippet: buildSnippet(row.short_description || row.search_text),
        score: Number(row.rank_score ?? 0),
      }));
    },

    async exportSnapshot(): Promise<SkillingSnapshot> {
      const [
        topicsRes,
        subskillsRes,
        sessionsRes,
        messagesRes,
        misconceptionsRes,
        flashcardsRes,
        cardReviewsRes,
        kbEntriesRes,
        kbEntrySubskillsRes,
        kbEntryLinksRes,
        kbEntryRevisionsRes,
        kbSuggestionsRes,
        settingsRes,
      ] = await Promise.all([
        pool.query<{
          id: string;
          slug: string;
          title: string;
          description: string;
          target_level: 4 | 5;
          tutor_phase: TutorPhase;
          current_subskill_id: string | null;
          difficulty_bias: number;
          created_at: string;
          updated_at: string;
        }>("SELECT * FROM topics ORDER BY created_at ASC"),
        pool.query<Parameters<typeof mapSubskillRow>[0]>(
          "SELECT * FROM subskills ORDER BY topic_id ASC, sort_order ASC"
        ),
        pool.query<{
          id: string;
          topic_id: string;
          status: SessionStatus;
          focus_subskill_id: string | null;
          last_extracted_message_id: string | null;
          summary_markdown: string | null;
          started_at: string;
          closed_at: string | null;
        }>("SELECT * FROM sessions ORDER BY started_at ASC"),
        pool.query<{
          id: string;
          session_id: string;
          seq: number;
          role: "user" | "assistant" | "system";
          content: string;
          subskill_id: string | null;
          tutor_phase: TutorPhase | null;
          metadata_json: string | null;
          created_at: string;
        }>("SELECT * FROM messages ORDER BY session_id ASC, seq ASC"),
        pool.query<{
          id: string;
          topic_id: string;
          subskill_id: string;
          session_id: string;
          description: string;
          resolved: number;
          created_at: string;
          resolved_at: string | null;
        }>("SELECT * FROM misconceptions ORDER BY created_at ASC"),
        pool.query<{
          id: string;
          topic_id: string;
          subskill_id: string;
          source_session_id: string;
          card_type: CardType;
          front: string;
          back: string;
          status: CardStatus;
          fsrs_state: FsrsState;
          due_at: string;
          stability: number;
          difficulty: number;
          elapsed_days: number;
          scheduled_days: number;
          reps: number;
          lapses: number;
          consecutive_correct: number;
          last_review_at: string | null;
          created_at: string;
          updated_at: string;
        }>("SELECT * FROM flashcards ORDER BY created_at ASC"),
        pool.query<{
          id: string;
          flashcard_id: string;
          rating: 1 | 2 | 3 | 4;
          elapsed_ms: number | null;
          state_before: FsrsState;
          state_after: FsrsState;
          stability_after: number;
          difficulty_after: number;
          reviewed_at: string;
        }>("SELECT * FROM card_reviews ORDER BY reviewed_at ASC"),
        pool.query<RawDsqlKbEntryRow>(
          "SELECT * FROM kb_entries ORDER BY created_at ASC"
        ),
        pool.query<{
          entry_id: string;
          subskill_id: string;
          topic_id: string;
          sort_order: number;
        }>("SELECT * FROM kb_entry_subskills ORDER BY entry_id ASC, sort_order ASC"),
        pool.query<{
          from_entry_id: string;
          to_entry_id: string;
          relation: KbLinkRelation;
        }>("SELECT * FROM kb_entry_links ORDER BY from_entry_id ASC, to_entry_id ASC"),
        pool.query<{
          id: string;
          entry_id: string;
          trigger_type: KbRevisionTrigger;
          change_summary: string;
          snapshot_title: string;
          snapshot_short_description: string;
          snapshot_body_json: string;
          created_at: string;
        }>("SELECT * FROM kb_entry_revisions ORDER BY created_at ASC"),
        pool.query<Parameters<typeof mapDsqlKbSuggestionRow>[0]>(
          "SELECT * FROM kb_suggestions ORDER BY created_at ASC"
        ),
        pool.query<{
          key: string;
          value_json: string;
          updated_at: string;
        }>(
          "SELECT key, value_json, updated_at FROM app_settings WHERE key NOT LIKE 'api_key_%' ORDER BY key ASC"
        ),
      ]);

      return {
        version: 2,
        exportedAt: new Date().toISOString(),
        topics: topicsRes.rows.map((r) => ({
          id: r.id,
          slug: r.slug,
          title: r.title,
          description: r.description,
          targetLevel: Number(r.target_level) as 4 | 5,
          tutorPhase: r.tutor_phase,
          currentSubskillId: r.current_subskill_id,
          difficultyBias: Number(r.difficulty_bias),
          createdAt: r.created_at,
          updatedAt: r.updated_at,
        })),
        subskills: subskillsRes.rows.map(mapSubskillRow),
        sessions: sessionsRes.rows.map((r) => ({
          id: r.id,
          topicId: r.topic_id,
          status: r.status,
          focusSubskillId: r.focus_subskill_id,
          lastExtractedMessageId: r.last_extracted_message_id,
          summaryMarkdown: r.summary_markdown,
          startedAt: r.started_at,
          closedAt: r.closed_at,
        })),
        messages: messagesRes.rows.map((r) => ({
          id: r.id,
          sessionId: r.session_id,
          seq: Number(r.seq),
          role: r.role,
          content: r.content,
          subskillId: r.subskill_id,
          tutorPhase: r.tutor_phase,
          metadataJson: r.metadata_json,
          createdAt: r.created_at,
        })),
        misconceptions: misconceptionsRes.rows.map((r) => ({
          id: r.id,
          topicId: r.topic_id,
          subskillId: r.subskill_id,
          sessionId: r.session_id,
          description: r.description,
          resolved: Number(r.resolved) === 1,
          createdAt: r.created_at,
          resolvedAt: r.resolved_at,
        })),
        flashcards: flashcardsRes.rows.map((r) => ({
          id: r.id,
          topicId: r.topic_id,
          subskillId: r.subskill_id,
          sourceSessionId: r.source_session_id,
          cardType: r.card_type,
          front: r.front,
          back: r.back,
          status: r.status,
          fsrsState: r.fsrs_state,
          dueAt: r.due_at,
          stability: Number(r.stability),
          difficulty: Number(r.difficulty),
          elapsedDays: Number(r.elapsed_days),
          scheduledDays: Number(r.scheduled_days),
          reps: Number(r.reps),
          lapses: Number(r.lapses),
          consecutiveCorrect: Number(r.consecutive_correct),
          lastReviewAt: r.last_review_at,
          createdAt: r.created_at,
          updatedAt: r.updated_at,
        })),
        cardReviews: cardReviewsRes.rows.map((r) => ({
          id: r.id,
          flashcardId: r.flashcard_id,
          rating: Number(r.rating) as 1 | 2 | 3 | 4,
          elapsedMs: r.elapsed_ms !== null ? Number(r.elapsed_ms) : null,
          stateBefore: r.state_before,
          stateAfter: r.state_after,
          stabilityAfter: Number(r.stability_after),
          difficultyAfter: Number(r.difficulty_after),
          reviewedAt: r.reviewed_at,
        })),
        kbEntries: kbEntriesRes.rows.map(mapDsqlKbEntryRow),
        kbEntrySubskills: kbEntrySubskillsRes.rows.map((r) => ({
          entryId: r.entry_id,
          subskillId: r.subskill_id,
          topicId: r.topic_id,
          sortOrder: Number(r.sort_order),
        })),
        kbEntryLinks: kbEntryLinksRes.rows.map((r) => ({
          fromEntryId: r.from_entry_id,
          toEntryId: r.to_entry_id,
          relation: r.relation,
        })),
        kbEntryRevisions: kbEntryRevisionsRes.rows.map((r) => ({
          id: r.id,
          entryId: r.entry_id,
          triggerType: r.trigger_type,
          changeSummary: r.change_summary,
          snapshotTitle: r.snapshot_title,
          snapshotShortDescription: r.snapshot_short_description,
          snapshotBodyJson: r.snapshot_body_json,
          createdAt: r.created_at,
        })),
        kbSuggestions: kbSuggestionsRes.rows.map(mapDsqlKbSuggestionRow),
        appSettings: stripSecretSettings(
          settingsRes.rows.map((r) => ({
            key: r.key,
            valueJson: r.value_json,
            updatedAt: r.updated_at,
          }))
        ),
      };
    },

    async importSnapshot(snapshot: SkillingSnapshot): Promise<void> {
      const safeSettings = stripSecretSettings(snapshot.appSettings);

      await deleteSearchTokensInChunks("TRUE", []);
      await deleteIdsInChunks(
        "kb_suggestions",
        "SELECT id FROM kb_suggestions",
        []
      );
      await deleteIdsInChunks(
        "kb_entry_revisions",
        "SELECT id FROM kb_entry_revisions",
        []
      );
      await deleteTuplesInChunks(
        "kb_entry_links",
        ["from_entry_id", "to_entry_id", "relation"],
        "TRUE",
        []
      );
      await deleteTuplesInChunks(
        "kb_entry_subskills",
        ["entry_id", "subskill_id"],
        "TRUE",
        []
      );
      await deleteIdsInChunks("kb_entries", "SELECT id FROM kb_entries", []);
      await deleteIdsInChunks("card_reviews", "SELECT id FROM card_reviews", []);
      await deleteIdsInChunks("flashcards", "SELECT id FROM flashcards", []);
      await deleteIdsInChunks(
        "misconceptions",
        "SELECT id FROM misconceptions",
        []
      );
      await deleteIdsInChunks("messages", "SELECT id FROM messages", []);
      await deleteIdsInChunks("sessions", "SELECT id FROM sessions", []);
      await deleteIdsInChunks("subskills", "SELECT id FROM subskills", []);
      await deleteIdsInChunks("topics", "SELECT id FROM topics", []);
      await runTx(async (client) => {
        await client.query("DELETE FROM app_settings");
      });

      const insertChunked = async <T>(
        items: T[],
        insertFn: (client: DsqlTransactionClient, chunk: T[]) => Promise<void>
      ) => {
        for (let i = 0; i < items.length; i += INSERT_CHUNK_SIZE) {
          const chunk = items.slice(i, i + INSERT_CHUNK_SIZE);
          await runTx((client) => insertFn(client, chunk));
        }
      };

      await insertChunked(snapshot.topics, async (client, chunk) => {
        for (const t of chunk) {
          await client.query(
            `INSERT INTO topics (
               id, slug, title, description, target_level, tutor_phase,
               current_subskill_id, difficulty_bias, created_at, updated_at
             ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
            [
              t.id,
              t.slug,
              t.title,
              t.description,
              t.targetLevel,
              t.tutorPhase,
              t.currentSubskillId,
              t.difficultyBias,
              t.createdAt,
              t.updatedAt,
            ]
          );
        }
      });

      await insertChunked(snapshot.subskills, async (client, chunk) => {
        for (const s of chunk) {
          await client.query(
            `INSERT INTO subskills (
               id, topic_id, parent_subskill_id, sort_order, title, level,
               independent_checks, unprompted_recall_passed, kb_status, updated_at
             ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
            [
              s.id,
              s.topicId,
              s.parentSubskillId,
              s.sortOrder,
              s.title,
              s.level,
              s.independentChecks,
              s.unpromptedRecallPassed ? 1 : 0,
              s.kbStatus,
              s.updatedAt,
            ]
          );
        }
      });

      await insertChunked(snapshot.sessions, async (client, chunk) => {
        for (const s of chunk) {
          await client.query(
            `INSERT INTO sessions (
               id, topic_id, status, focus_subskill_id, last_extracted_message_id,
               summary_markdown, started_at, closed_at
             ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
            [
              s.id,
              s.topicId,
              s.status,
              s.focusSubskillId,
              s.lastExtractedMessageId,
              s.summaryMarkdown,
              s.startedAt,
              s.closedAt,
            ]
          );
        }
      });

      await insertChunked(snapshot.messages, async (client, chunk) => {
        for (const m of chunk) {
          await client.query(
            `INSERT INTO messages (
               id, session_id, seq, role, content, subskill_id, tutor_phase, metadata_json, created_at
             ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
            [
              m.id,
              m.sessionId,
              m.seq,
              m.role,
              m.content,
              m.subskillId,
              m.tutorPhase,
              m.metadataJson,
              m.createdAt,
            ]
          );
        }
      });

      await insertChunked(snapshot.misconceptions, async (client, chunk) => {
        for (const m of chunk) {
          await client.query(
            `INSERT INTO misconceptions (
               id, topic_id, subskill_id, session_id, description, resolved, created_at, resolved_at
             ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
            [
              m.id,
              m.topicId,
              m.subskillId,
              m.sessionId,
              m.description,
              m.resolved ? 1 : 0,
              m.createdAt,
              m.resolvedAt,
            ]
          );
        }
      });

      await insertChunked(snapshot.flashcards, async (client, chunk) => {
        for (const f of chunk) {
          await client.query(
            `INSERT INTO flashcards (
               id, topic_id, subskill_id, source_session_id, card_type, front, back,
               status, fsrs_state, due_at, stability, difficulty, elapsed_days,
               scheduled_days, reps, lapses, consecutive_correct, last_review_at,
               created_at, updated_at
             ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20)`,
            [
              f.id,
              f.topicId,
              f.subskillId,
              f.sourceSessionId,
              f.cardType,
              f.front,
              f.back,
              f.status,
              f.fsrsState,
              f.dueAt,
              f.stability,
              f.difficulty,
              f.elapsedDays,
              f.scheduledDays,
              f.reps,
              f.lapses,
              f.consecutiveCorrect,
              f.lastReviewAt,
              f.createdAt,
              f.updatedAt,
            ]
          );
        }
      });

      await insertChunked(snapshot.cardReviews, async (client, chunk) => {
        for (const r of chunk) {
          await client.query(
            `INSERT INTO card_reviews (
               id, flashcard_id, rating, elapsed_ms, state_before, state_after,
               stability_after, difficulty_after, reviewed_at
             ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
            [
              r.id,
              r.flashcardId,
              r.rating,
              r.elapsedMs,
              r.stateBefore,
              r.stateAfter,
              r.stabilityAfter,
              r.difficultyAfter,
              r.reviewedAt,
            ]
          );
        }
      });

      await insertChunked(snapshot.kbEntries, async (client, chunk) => {
        for (const e of chunk) {
          await client.query(
            `INSERT INTO kb_entries (
               id, topic_id, entry_type, subtype, slug, title, short_description,
               applies_to_json, body_json, search_text, status, confidence,
               source_session_ids_json, source_card_ids_json, user_edited,
               last_synthesized_at, created_at, updated_at
             ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18)`,
            [
              e.id,
              e.topicId,
              e.entryType,
              e.subtype,
              e.slug,
              e.title,
              e.shortDescription,
              e.appliesToJson,
              e.bodyJson,
              e.searchText,
              e.status,
              e.confidence,
              e.sourceSessionIdsJson,
              e.sourceCardIdsJson,
              e.userEdited ? 1 : 0,
              e.lastSynthesizedAt,
              e.createdAt,
              e.updatedAt,
            ]
          );
        }
      });

      for (const e of snapshot.kbEntries) {
        await runTx(async (client) => {
          await replaceEntrySearchTokens(client, {
            entryId: e.id,
            entryType: e.entryType,
            tokens: computeKbEntryTokens(e),
          });
        });
      }

      await insertChunked(snapshot.kbEntrySubskills, async (client, chunk) => {
        for (const s of chunk) {
          await client.query(
            `INSERT INTO kb_entry_subskills (entry_id, subskill_id, topic_id, sort_order)
             VALUES ($1, $2, $3, $4)`,
            [s.entryId, s.subskillId, s.topicId, s.sortOrder]
          );
        }
      });

      await insertChunked(snapshot.kbEntryLinks, async (client, chunk) => {
        for (const l of chunk) {
          await client.query(
            `INSERT INTO kb_entry_links (from_entry_id, to_entry_id, relation)
             VALUES ($1, $2, $3)`,
            [l.fromEntryId, l.toEntryId, l.relation]
          );
        }
      });

      await insertChunked(snapshot.kbEntryRevisions, async (client, chunk) => {
        for (const r of chunk) {
          await client.query(
            `INSERT INTO kb_entry_revisions (
               id, entry_id, trigger_type, change_summary, snapshot_title,
               snapshot_short_description, snapshot_body_json, created_at
             ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
            [
              r.id,
              r.entryId,
              r.triggerType,
              r.changeSummary,
              r.snapshotTitle,
              r.snapshotShortDescription,
              r.snapshotBodyJson,
              r.createdAt,
            ]
          );
        }
      });

      await insertChunked(snapshot.kbSuggestions, async (client, chunk) => {
        for (const sg of chunk) {
          await client.query(
            `INSERT INTO kb_suggestions (
               id, topic_id, subskill_id, entry_type, subtype, target_entry_id,
               proposed_title, rationale, status, created_at, updated_at
             ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
            [
              sg.id,
              sg.topicId,
              sg.subskillId,
              sg.entryType,
              sg.subtype,
              sg.targetEntryId,
              sg.proposedTitle,
              sg.rationale,
              sg.status,
              sg.createdAt,
              sg.updatedAt,
            ]
          );
        }
      });

      await insertChunked(safeSettings, async (client, chunk) => {
        for (const setting of chunk) {
          await client.query(
            `INSERT INTO app_settings (key, value_json, updated_at)
             VALUES ($1, $2, $3)`,
            [setting.key, setting.valueJson, setting.updatedAt]
          );
        }
      });
    },
  };
}
