import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type Database from "better-sqlite3";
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
import { parseSearchQuery } from "../kb/searchTokenizer.js";
import { runMigrations } from "./migrations.js";
import { stripSecretSettings } from "./snapshot.js";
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

export function slugifyTitle(title: string): string {
  const base = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
  return base || "topic";
}

function generateUniqueSlug(db: Database.Database, title: string): string {
  const base = slugifyTitle(title);
  const checkStmt = db.prepare("SELECT 1 FROM topics WHERE slug = ?");
  if (!checkStmt.get(base)) {
    return base;
  }
  for (let i = 2; i < 1000; i += 1) {
    const candidate = `${base}-${i}`;
    if (!checkStmt.get(candidate)) {
      return candidate;
    }
  }
  return `${base}-${randomUUID().slice(0, 8)}`;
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
    targetLevel: row.target_level,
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
    sortOrder: row.sort_order,
    title: row.title,
    level: row.level,
    independentChecks: row.independent_checks,
    unpromptedRecallPassed: row.unprompted_recall_passed === 1,
    kbStatus: row.kb_status,
    updatedAt: row.updated_at,
  };
}

interface RawKbEntryRow {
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

function mapKbEntryRow(row: RawKbEntryRow): KbEntryRecord {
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

function mapKbSuggestionRow(row: {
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

function generateUniqueKbEntrySlug(
  db: Database.Database,
  rawTitleOrSlug: string,
  excludeId?: string
): string {
  const base = slugifyTitle(rawTitleOrSlug);
  const checkStmt = db.prepare("SELECT id FROM kb_entries WHERE slug = ?");
  const isFree = (candidate: string) => {
    const hit = checkStmt.get(candidate) as { id: string } | undefined;
    return !hit || hit.id === excludeId;
  };
  if (isFree(base)) return base;
  for (let i = 2; i < 1000; i += 1) {
    const candidate = `${base}-${i}`;
    if (isFree(candidate)) return candidate;
  }
  return `${base}-${randomUUID().slice(0, 8)}`;
}

function buildSnippet(text: string): string {
  const normalized = text.replace(/\s+/g, " ").trim();
  return normalized.length > 200 ? `${normalized.slice(0, 197)}...` : normalized;
}

interface RawTopicRecordRow {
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

function mapTopicRecordRow(r: RawTopicRecordRow): TopicRecord {
  return {
    id: r.id,
    slug: r.slug,
    title: r.title,
    description: r.description,
    targetLevel: r.target_level === 5 ? 5 : 4,
    tutorPhase: r.tutor_phase,
    currentSubskillId: r.current_subskill_id,
    difficultyBias: r.difficulty_bias,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

interface RawFlashcardRow {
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

function mapFlashcardRow(r: RawFlashcardRow): FlashcardRecord {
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
    stability: r.stability,
    difficulty: r.difficulty,
    elapsedDays: r.elapsed_days,
    scheduledDays: r.scheduled_days,
    reps: r.reps,
    lapses: r.lapses,
    consecutiveCorrect: r.consecutive_correct,
    lastReviewAt: r.last_review_at,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

function mapMisconceptionRow(r: {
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
    resolved: r.resolved === 1,
    createdAt: r.created_at,
    resolvedAt: r.resolved_at,
  };
}

function mapSessionRow(row: {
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
      SELECT COUNT(*)
      FROM subskills s
      WHERE s.topic_id = t.id
    ) AS subskill_count,
    (
      SELECT COUNT(*)
      FROM subskills s
      WHERE s.topic_id = t.id AND s.level >= t.target_level
    ) AS mastered_subskill_count,
    (
      SELECT COUNT(*)
      FROM subskills s
      WHERE s.topic_id = t.id AND s.kb_status = 'migrated'
    ) AS migrated_subskill_count,
    (
      SELECT COUNT(*)
      FROM flashcards f
      WHERE f.topic_id = t.id AND f.status = 'active' AND f.due_at <= ?
    ) AS due_card_count,
    (
      SELECT COUNT(*)
      FROM kb_entries e
      WHERE e.topic_id = t.id
    ) AS owned_kb_entry_count
  FROM topics t
`;

export function createSqliteDataStore(
  db: Database.Database,
  options: { ownsConnection?: boolean } = {}
): DataStore {
  const ownsConnection = options.ownsConnection ?? false;

  return {
    driver: "sqlite",

    async ping(): Promise<void> {
      db.prepare("SELECT 1").get();
    },

    async close(): Promise<void> {
      if (ownsConnection) {
        db.close();
      }
    },

    async getSettingsMap(): Promise<Map<string, string>> {
      const rows = db
        .prepare("SELECT key, value_json FROM app_settings")
        .all() as Array<{ key: string; value_json: string }>;
      const map = new Map<string, string>();
      for (const row of rows) {
        try {
          const parsed: unknown = JSON.parse(row.value_json);
          if (typeof parsed === "string") {
            map.set(row.key, parsed);
          }
        } catch {
          // Ignore malformed legacy entries
        }
      }
      return map;
    },

    async applySettingsUpdates(
      updates: Array<{ key: string; value: string | null }>
    ): Promise<void> {
      const now = new Date().toISOString();
      const upsertStmt = db.prepare(`
        INSERT INTO app_settings (key, value_json, updated_at)
        VALUES (?, ?, ?)
        ON CONFLICT(key) DO UPDATE SET
          value_json = excluded.value_json,
          updated_at = excluded.updated_at
      `);
      const deleteStmt = db.prepare("DELETE FROM app_settings WHERE key = ?");

      const tx = db.transaction(() => {
        for (const item of updates) {
          if (item.value === null) {
            deleteStmt.run(item.key);
          } else {
            upsertStmt.run(item.key, JSON.stringify(item.value), now);
          }
        }
      });
      tx();
    },

    async getWorkspaceOverviewCounts(
      nowIso: string
    ): Promise<WorkspaceOverviewCounts> {
      const topicCounts = db
        .prepare(`
          SELECT
            COUNT(*) AS total,
            COALESCE(SUM(CASE WHEN tutor_phase != 'completed' THEN 1 ELSE 0 END), 0) AS active,
            COALESCE(SUM(CASE WHEN tutor_phase = 'completed' THEN 1 ELSE 0 END), 0) AS mastered
          FROM topics
        `)
        .get() as { total: number; active: number; mastered: number };

      const dueRow = db
        .prepare(`
          SELECT COUNT(*) AS count
          FROM flashcards
          WHERE status = 'active' AND due_at <= ?
        `)
        .get(nowIso) as { count: number };

      const cohortRow = db
        .prepare(`
          SELECT COUNT(*) AS count
          FROM subskills
          WHERE kb_status IN ('ready_to_migrate', 'update_pending')
        `)
        .get() as { count: number };

      const kbRow = db
        .prepare("SELECT COUNT(*) AS count FROM kb_entries")
        .get() as { count: number };

      const suggestionRow = db
        .prepare(
          "SELECT COUNT(*) AS count FROM kb_suggestions WHERE status = 'pending'"
        )
        .get() as { count: number };

      return {
        topicsCount: topicCounts.total ?? 0,
        activeTopicsCount: topicCounts.active ?? 0,
        masteredTopicsCount: topicCounts.mastered ?? 0,
        dueCardsCount: dueRow.count ?? 0,
        readyCohortsCount: cohortRow.count ?? 0,
        kbEntriesCount: kbRow.count ?? 0,
        pendingKbSuggestionsCount: suggestionRow.count ?? 0,
      };
    },

    async listTopics(limit = 50): Promise<TopicSummary[]> {
      const nowIso = new Date().toISOString();
      const rows = db
        .prepare(
          `${TOPIC_SUMMARY_SELECT} ORDER BY t.updated_at DESC LIMIT ?`
        )
        .all(nowIso, limit) as RawTopicSummaryRow[];
      return rows.map(mapTopicSummary);
    },

    async getTopicById(id: string): Promise<TopicSummary | null> {
      const nowIso = new Date().toISOString();
      const row = db
        .prepare(`${TOPIC_SUMMARY_SELECT} WHERE t.id = ?`)
        .get(nowIso, id) as RawTopicSummaryRow | undefined;
      return row ? mapTopicSummary(row) : null;
    },

    async getTopicRecordById(id: string): Promise<TopicRecord | null> {
      const row = db
        .prepare("SELECT * FROM topics WHERE id = ?")
        .get(id) as RawTopicRecordRow | undefined;
      return row ? mapTopicRecordRow(row) : null;
    },

    async getTopicRecordBySlug(slug: string): Promise<TopicRecord | null> {
      const row = db
        .prepare("SELECT * FROM topics WHERE slug = ?")
        .get(slug) as RawTopicRecordRow | undefined;
      return row ? mapTopicRecordRow(row) : null;
    },

    async createTopic(input: CreateTopicInput): Promise<TopicSummary> {
      const id = randomUUID();
      const slug = generateUniqueSlug(db, input.title);
      const now = new Date().toISOString();
      const targetLevel = input.targetLevel ?? 4;
      const description = input.description ?? "";
      const tutorPhase = input.tutorPhase ?? "diagnostic";

      db.prepare(`
        INSERT INTO topics (
          id, slug, title, description, target_level, tutor_phase, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `).run(id, slug, input.title, description, targetLevel, tutorPhase, now, now);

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
    },

    async updateTopic(
      topicId: string,
      patch: UpdateTopicRecordInput
    ): Promise<TopicRecord | null> {
      const existing = db
        .prepare("SELECT * FROM topics WHERE id = ?")
        .get(topicId) as RawTopicRecordRow | undefined;
      if (!existing) return null;

      const now = new Date().toISOString();
      const title = patch.title ?? existing.title;
      const description = patch.description ?? existing.description;
      const targetLevel = patch.targetLevel ?? existing.target_level;
      const tutorPhase = patch.tutorPhase ?? existing.tutor_phase;
      const currentSubskillId =
        patch.currentSubskillId !== undefined
          ? patch.currentSubskillId
          : existing.current_subskill_id;
      const difficultyBias = patch.difficultyBias ?? existing.difficulty_bias;

      db.prepare(`
        UPDATE topics
        SET title = ?, description = ?, target_level = ?, tutor_phase = ?,
            current_subskill_id = ?, difficulty_bias = ?, updated_at = ?
        WHERE id = ?
      `).run(
        title,
        description,
        targetLevel,
        tutorPhase,
        currentSubskillId,
        difficultyBias,
        now,
        topicId
      );

      const updated = db
        .prepare("SELECT * FROM topics WHERE id = ?")
        .get(topicId) as RawTopicRecordRow;
      return mapTopicRecordRow(updated);
    },

    async deleteTopic(
      topicId: string,
      options: DeleteTopicOptions = {}
    ): Promise<boolean> {
      const deleteKbEntries = options.deleteKbEntries ?? false;
      return db.transaction(() => {
        if (!deleteKbEntries) {
          db.prepare(
            "UPDATE kb_entries SET topic_id = NULL WHERE topic_id = ?"
          ).run(topicId);
        }
        const res = db
          .prepare("DELETE FROM topics WHERE id = ?")
          .run(topicId);
        return res.changes > 0;
      })();
    },

    async upsertSubskills(
      topicId: string,
      subskills: UpsertSubskillInput[]
    ): Promise<SubskillRecord[]> {
      const now = new Date().toISOString();
      const upsertStmt = db.prepare(`
        INSERT INTO subskills (
          id, topic_id, parent_subskill_id, sort_order, title, level,
          independent_checks, unprompted_recall_passed, kb_status, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          parent_subskill_id = excluded.parent_subskill_id,
          sort_order = excluded.sort_order,
          title = excluded.title,
          level = excluded.level,
          independent_checks = excluded.independent_checks,
          unprompted_recall_passed = excluded.unprompted_recall_passed,
          kb_status = excluded.kb_status,
          updated_at = excluded.updated_at
      `);

      const saved: SubskillRecord[] = [];
      const tx = db.transaction(() => {
        for (const item of subskills) {
          const id = item.id ?? randomUUID();
          const level = item.level ?? 0;
          const checks = item.independentChecks ?? 0;
          const recall = item.unpromptedRecallPassed ?? false;
          const kbStatus = item.kbStatus ?? "locked";
          const parentId = item.parentSubskillId ?? null;
          upsertStmt.run(
            id,
            topicId,
            parentId,
            item.sortOrder,
            item.title,
            level,
            checks,
            recall ? 1 : 0,
            kbStatus,
            now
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
      });
      tx();
      return saved;
    },

    async listSubskillsByTopic(topicId: string): Promise<SubskillRecord[]> {
      const rows = db
        .prepare(
          "SELECT * FROM subskills WHERE topic_id = ? ORDER BY sort_order ASC"
        )
        .all(topicId) as Array<{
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
      }>;
      return rows.map(mapSubskillRow);
    },

    async getSubskillById(subskillId: string): Promise<SubskillRecord | null> {
      const row = db
        .prepare("SELECT * FROM subskills WHERE id = ?")
        .get(subskillId) as Parameters<typeof mapSubskillRow>[0] | undefined;
      return row ? mapSubskillRow(row) : null;
    },

    async applySubskillCheck(
      input: ApplySubskillCheckInput
    ): Promise<SubskillRecord | null> {
      const now = new Date().toISOString();
      const tx = db.transaction(() => {
        const current = db
          .prepare("SELECT * FROM subskills WHERE id = ?")
          .get(input.subskillId) as
          | Parameters<typeof mapSubskillRow>[0]
          | undefined;
        if (!current) return null;

        const nextLevel = Math.max(0, Math.min(5, Math.round(input.newLevel)));
        let nextChecks = current.independent_checks;
        let nextRecall = current.unprompted_recall_passed;

        if (nextLevel > current.level) {
          nextChecks = 0;
          nextRecall = 0;
        } else if (nextLevel < current.level) {
          nextChecks = 0;
          nextRecall = 0;
        } else if (input.passed) {
          nextChecks = current.independent_checks + 1;
          if (input.checkType === "unprompted_recall") {
            nextRecall = 1;
          }
        }

        const nextKbStatus: SubskillKbStatus =
          current.kb_status === "migrated" &&
          (nextLevel !== current.level || !input.passed)
            ? "update_pending"
            : current.kb_status;

        db.prepare(`
          UPDATE subskills
          SET level = ?, independent_checks = ?, unprompted_recall_passed = ?,
              kb_status = ?, updated_at = ?
          WHERE id = ?
        `).run(
          nextLevel,
          nextChecks,
          nextRecall,
          nextKbStatus,
          now,
          input.subskillId
        );

        const updated = db
          .prepare("SELECT * FROM subskills WHERE id = ?")
          .get(input.subskillId) as Parameters<typeof mapSubskillRow>[0];
        return mapSubskillRow(updated);
      });
      return tx();
    },

    async updateSubskillKbStatus(
      subskillId: string,
      kbStatus: SubskillKbStatus
    ): Promise<void> {
      const now = new Date().toISOString();
      db.prepare(
        "UPDATE subskills SET kb_status = ?, updated_at = ? WHERE id = ?"
      ).run(kbStatus, now, subskillId);
    },

    async deleteSubskill(subskillId: string): Promise<boolean> {
      const tx = db.transaction(() => {
        db.prepare(
          "UPDATE topics SET current_subskill_id = NULL WHERE current_subskill_id = ?"
        ).run(subskillId);
        const res = db
          .prepare("DELETE FROM subskills WHERE id = ?")
          .run(subskillId);
        return res.changes > 0;
      });
      return tx();
    },

    async upsertMisconception(
      input: UpsertMisconceptionInput
    ): Promise<MisconceptionRecord> {
      const now = new Date().toISOString();
      const normalized = input.description.trim();
      const tx = db.transaction(() => {
        const existingOpen = db
          .prepare(
            "SELECT * FROM misconceptions WHERE topic_id = ? AND subskill_id = ? AND resolved = 0 ORDER BY created_at DESC"
          )
          .all(input.topicId, input.subskillId) as Array<
          Parameters<typeof mapMisconceptionRow>[0]
        >;

        const exact = existingOpen.find(
          (row) => row.description.trim().toLowerCase() === normalized.toLowerCase()
        );

        if (input.resolved) {
          const target = exact ?? existingOpen[0];
          if (target) {
            db.prepare(
              "UPDATE misconceptions SET resolved = 1, resolved_at = ? WHERE id = ?"
            ).run(now, target.id);
            const updated = db
              .prepare("SELECT * FROM misconceptions WHERE id = ?")
              .get(target.id) as Parameters<typeof mapMisconceptionRow>[0];
            return mapMisconceptionRow(updated);
          }
        } else if (exact) {
          return mapMisconceptionRow(exact);
        }

        const id = randomUUID();
        const resolvedFlag = input.resolved ? 1 : 0;
        const resolvedAt = input.resolved ? now : null;
        db.prepare(`
          INSERT INTO misconceptions (
            id, topic_id, subskill_id, session_id, description, resolved, created_at, resolved_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          id,
          input.topicId,
          input.subskillId,
          input.sessionId,
          normalized,
          resolvedFlag,
          now,
          resolvedAt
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
      return tx();
    },

    async listMisconceptionsByTopic(
      topicId: string
    ): Promise<MisconceptionRecord[]> {
      const rows = db
        .prepare(
          "SELECT * FROM misconceptions WHERE topic_id = ? ORDER BY resolved ASC, created_at DESC"
        )
        .all(topicId) as Array<Parameters<typeof mapMisconceptionRow>[0]>;
      return rows.map(mapMisconceptionRow);
    },

    async createSession(
      topicId: string,
      focusSubskillId: string | null = null
    ): Promise<SessionRecord> {
      const id = randomUUID();
      const startedAt = new Date().toISOString();
      db.prepare(`
        INSERT INTO sessions (id, topic_id, status, focus_subskill_id, started_at)
        VALUES (?, ?, 'active', ?, ?)
      `).run(id, topicId, focusSubskillId, startedAt);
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
      const row = db
        .prepare("SELECT * FROM sessions WHERE id = ?")
        .get(sessionId) as
        | {
            id: string;
            topic_id: string;
            status: SessionStatus;
            focus_subskill_id: string | null;
            last_extracted_message_id: string | null;
            summary_markdown: string | null;
            started_at: string;
            closed_at: string | null;
          }
        | undefined;
      if (!row) return null;
      return mapSessionRow(row);
    },

    async listSessionsByTopic(topicId: string): Promise<SessionRecord[]> {
      const rows = db
        .prepare(
          "SELECT * FROM sessions WHERE topic_id = ? ORDER BY started_at DESC"
        )
        .all(topicId) as Array<Parameters<typeof mapSessionRow>[0]>;
      return rows.map(mapSessionRow);
    },

    async updateSession(
      sessionId: string,
      patch: UpdateSessionRecordInput
    ): Promise<SessionRecord | null> {
      const existing = db
        .prepare("SELECT * FROM sessions WHERE id = ?")
        .get(sessionId) as Parameters<typeof mapSessionRow>[0] | undefined;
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

      db.prepare(`
        UPDATE sessions
        SET status = ?, focus_subskill_id = ?, last_extracted_message_id = ?,
            summary_markdown = ?, closed_at = ?
        WHERE id = ?
      `).run(
        status,
        focusSubskillId,
        lastExtractedMessageId,
        summaryMarkdown,
        closedAt,
        sessionId
      );

      const updated = db
        .prepare("SELECT * FROM sessions WHERE id = ?")
        .get(sessionId) as Parameters<typeof mapSessionRow>[0];
      return mapSessionRow(updated);
    },

    async getOrCreateBookkeepingSession(topicId: string): Promise<SessionRecord> {
      const existing = db
        .prepare(
          "SELECT * FROM sessions WHERE topic_id = ? ORDER BY started_at DESC LIMIT 1"
        )
        .get(topicId) as Parameters<typeof mapSessionRow>[0] | undefined;
      if (existing) {
        return mapSessionRow(existing);
      }

      const id = randomUUID();
      const now = new Date().toISOString();
      db.prepare(`
        INSERT INTO sessions (id, topic_id, status, started_at, closed_at)
        VALUES (?, ?, 'closed', ?, ?)
      `).run(id, topicId, now, now);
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
      const tx = db.transaction(() => {
        const seqRow = db
          .prepare(
            "SELECT COALESCE(MAX(seq), 0) + 1 AS next_seq FROM messages WHERE session_id = ?"
          )
          .get(input.sessionId) as { next_seq: number };
        const seq = seqRow.next_seq;
        db.prepare(`
          INSERT INTO messages (
            id, session_id, seq, role, content, subskill_id, tutor_phase, metadata_json, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          id,
          input.sessionId,
          seq,
          input.role,
          input.content,
          input.subskillId ?? null,
          input.tutorPhase ?? null,
          input.metadataJson ?? null,
          createdAt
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
      return tx();
    },

    async listMessagesBySession(sessionId: string): Promise<MessageRecord[]> {
      const rows = db
        .prepare("SELECT * FROM messages WHERE session_id = ? ORDER BY seq ASC")
        .all(sessionId) as Array<{
        id: string;
        session_id: string;
        seq: number;
        role: "user" | "assistant" | "system";
        content: string;
        subskill_id: string | null;
        tutor_phase: TutorPhase | null;
        metadata_json: string | null;
        created_at: string;
      }>;
      return rows.map((r) => ({
        id: r.id,
        sessionId: r.session_id,
        seq: r.seq,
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
      const rows = db
        .prepare(`
          SELECT m.*
          FROM messages m
          JOIN sessions s ON s.id = m.session_id
          WHERE s.topic_id = ?
          ORDER BY m.created_at DESC, m.seq DESC
          LIMIT ?
        `)
        .all(topicId, limit) as Array<{
        id: string;
        session_id: string;
        seq: number;
        role: "user" | "assistant" | "system";
        content: string;
        subskill_id: string | null;
        tutor_phase: TutorPhase | null;
        metadata_json: string | null;
        created_at: string;
      }>;
      return rows.reverse().map((r) => ({
        id: r.id,
        sessionId: r.session_id,
        seq: r.seq,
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
      const now = new Date().toISOString();
      const stmt = db.prepare(`
        INSERT INTO flashcards (
          id, topic_id, subskill_id, source_session_id, card_type, front, back,
          status, fsrs_state, due_at, stability, difficulty, elapsed_days,
          scheduled_days, reps, lapses, consecutive_correct, last_review_at,
          created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'new', ?, 0, 0, 0, 0, 0, 0, 0, NULL, ?, ?)
      `);
      const created: FlashcardRecord[] = [];
      const tx = db.transaction(() => {
        for (const card of cards) {
          const id = card.id ?? randomUUID();
          const status = card.status ?? "draft";
          const dueAt = card.dueAt ?? now;
          stmt.run(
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
            now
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
      });
      tx();
      return created;
    },

    async deleteFlashcard(cardId: string): Promise<boolean> {
      const res = db
        .prepare("DELETE FROM flashcards WHERE id = ?")
        .run(cardId);
      return res.changes > 0;
    },

    async listFlashcards(
      filter: ListFlashcardsFilter = {}
    ): Promise<FlashcardWithContextRecord[]> {
      const clauses: string[] = [];
      const params: unknown[] = [];

      if (filter.topicId) {
        clauses.push("f.topic_id = ?");
        params.push(filter.topicId);
      }
      if (filter.subskillId) {
        clauses.push("f.subskill_id = ?");
        params.push(filter.subskillId);
      }
      if (filter.status && filter.status !== "all") {
        clauses.push("f.status = ?");
        params.push(filter.status);
      }
      if (filter.fsrsState) {
        clauses.push("f.fsrs_state = ?");
        params.push(filter.fsrsState);
      }
      if (filter.dueBeforeIso) {
        clauses.push("f.due_at <= ?");
        params.push(filter.dueBeforeIso);
      }
      if (filter.query?.trim()) {
        const q = `%${filter.query.trim().toLowerCase()}%`;
        clauses.push(
          "(LOWER(f.front) LIKE ? OR LOWER(f.back) LIKE ? OR LOWER(s.title) LIKE ? OR LOWER(t.title) LIKE ?)"
        );
        params.push(q, q, q, q);
      }

      const whereSql =
        clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
      const limit = filter.limit ?? 200;
      params.push(limit);

      const rows = db
        .prepare(`
          SELECT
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
          LIMIT ?
        `)
        .all(...params) as Array<
        RawFlashcardRow & {
          topic_title: string;
          topic_slug: string;
          subskill_title: string;
          subskill_level: number;
          subskill_kb_status: SubskillKbStatus;
        }
      >;

      return rows.map((r) => ({
        ...mapFlashcardRow(r),
        topicTitle: r.topic_title,
        topicSlug: r.topic_slug,
        subskillTitle: r.subskill_title,
        subskillLevel: r.subskill_level,
        subskillKbStatus: r.subskill_kb_status,
      }));
    },

    async getFlashcardById(
      cardId: string
    ): Promise<FlashcardWithContextRecord | null> {
      const row = db
        .prepare(`
          SELECT
            f.*,
            t.title AS topic_title,
            t.slug AS topic_slug,
            s.title AS subskill_title,
            s.level AS subskill_level,
            s.kb_status AS subskill_kb_status
          FROM flashcards f
          JOIN topics t ON t.id = f.topic_id
          JOIN subskills s ON s.id = f.subskill_id
          WHERE f.id = ?
        `)
        .get(cardId) as
        | (RawFlashcardRow & {
            topic_title: string;
            topic_slug: string;
            subskill_title: string;
            subskill_level: number;
            subskill_kb_status: SubskillKbStatus;
          })
        | undefined;
      if (!row) return null;
      return {
        ...mapFlashcardRow(row),
        topicTitle: row.topic_title,
        topicSlug: row.topic_slug,
        subskillTitle: row.subskill_title,
        subskillLevel: row.subskill_level,
        subskillKbStatus: row.subskill_kb_status,
      };
    },

    async updateFlashcard(
      cardId: string,
      patch: UpdateFlashcardInput
    ): Promise<FlashcardRecord | null> {
      const existing = db
        .prepare("SELECT * FROM flashcards WHERE id = ?")
        .get(cardId) as RawFlashcardRow | undefined;
      if (!existing) return null;

      const now = new Date().toISOString();
      const subskillId = patch.subskillId ?? existing.subskill_id;
      const cardType = patch.cardType ?? existing.card_type;
      const front = patch.front ?? existing.front;
      const back = patch.back ?? existing.back;
      const status = patch.status ?? existing.status;

      db.prepare(`
        UPDATE flashcards
        SET subskill_id = ?, card_type = ?, front = ?, back = ?, status = ?, updated_at = ?
        WHERE id = ?
      `).run(subskillId, cardType, front, back, status, now, cardId);

      const updated = db
        .prepare("SELECT * FROM flashcards WHERE id = ?")
        .get(cardId) as RawFlashcardRow;
      return mapFlashcardRow(updated);
    },

    async activateSessionDraftCards(
      sessionId: string,
      topicId: string,
      cards: CommitSessionCardInput[]
    ): Promise<FlashcardRecord[]> {
      const now = new Date().toISOString();
      const tx = db.transaction(() => {
        const keepIds = new Set(
          cards.map((c) => c.id).filter((id): id is string => Boolean(id))
        );
        const existingDrafts = db
          .prepare(
            "SELECT id FROM flashcards WHERE source_session_id = ? AND status = 'draft'"
          )
          .all(sessionId) as Array<{ id: string }>;

        const delStmt = db.prepare("DELETE FROM flashcards WHERE id = ?");
        for (const d of existingDrafts) {
          if (!keepIds.has(d.id)) {
            delStmt.run(d.id);
          }
        }

        const updateStmt = db.prepare(`
          UPDATE flashcards
          SET subskill_id = ?, card_type = ?, front = ?, back = ?,
              status = 'active', due_at = ?, updated_at = ?
          WHERE id = ? AND topic_id = ?
        `);
        const insertStmt = db.prepare(`
          INSERT INTO flashcards (
            id, topic_id, subskill_id, source_session_id, card_type, front, back,
            status, fsrs_state, due_at, stability, difficulty, elapsed_days,
            scheduled_days, reps, lapses, consecutive_correct, last_review_at,
            created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, 'active', 'new', ?, 0, 0, 0, 0, 0, 0, 0, NULL, ?, ?)
        `);

        const touchedSubskills = new Set<string>();
        const committed: FlashcardRecord[] = [];

        for (const item of cards) {
          touchedSubskills.add(item.subskillId);
          if (item.id) {
            const res = updateStmt.run(
              item.subskillId,
              item.cardType,
              item.front,
              item.back,
              now,
              now,
              item.id,
              topicId
            );
            if (res.changes > 0) {
              const row = db
                .prepare("SELECT * FROM flashcards WHERE id = ?")
                .get(item.id) as RawFlashcardRow;
              committed.push(mapFlashcardRow(row));
              continue;
            }
          }

          const id = item.id ?? randomUUID();
          insertStmt.run(
            id,
            topicId,
            item.subskillId,
            sessionId,
            item.cardType,
            item.front,
            item.back,
            now,
            now,
            now
          );
          const row = db
            .prepare("SELECT * FROM flashcards WHERE id = ?")
            .get(id) as RawFlashcardRow;
          committed.push(mapFlashcardRow(row));
        }

        const markPendingStmt = db.prepare(`
          UPDATE subskills
          SET kb_status = 'update_pending', updated_at = ?
          WHERE id = ? AND kb_status = 'migrated'
        `);
        for (const sid of touchedSubskills) {
          markPendingStmt.run(now, sid);
        }

        return committed;
      });
      return tx();
    },

    async recordFlashcardReview(
      input: RecordFlashcardReviewInput
    ): Promise<{ card: FlashcardRecord; review: CardReviewRecord } | null> {
      const reviewId = randomUUID();
      const tx = db.transaction(() => {
        const existing = db
          .prepare("SELECT * FROM flashcards WHERE id = ?")
          .get(input.flashcardId) as RawFlashcardRow | undefined;
        if (!existing) return null;

        db.prepare(`
          UPDATE flashcards
          SET fsrs_state = ?, due_at = ?, stability = ?, difficulty = ?,
              elapsed_days = ?, scheduled_days = ?, reps = ?, lapses = ?,
              consecutive_correct = ?, last_review_at = ?, updated_at = ?
          WHERE id = ?
        `).run(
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
          input.flashcardId
        );

        db.prepare(`
          INSERT INTO card_reviews (
            id, flashcard_id, rating, elapsed_ms, state_before, state_after,
            stability_after, difficulty_after, reviewed_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          reviewId,
          input.flashcardId,
          input.rating,
          input.elapsedMs ?? null,
          input.stateBefore,
          input.stateAfter,
          input.stabilityAfter,
          input.difficultyAfter,
          input.reviewedAt
        );

        const updatedCard = db
          .prepare("SELECT * FROM flashcards WHERE id = ?")
          .get(input.flashcardId) as RawFlashcardRow;

        return {
          card: mapFlashcardRow(updatedCard),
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
      return tx();
    },

    async listCohortMetrics(topicId?: string): Promise<CohortMetricRecord[]> {
      const subskills = db
        .prepare(
          topicId
            ? `SELECT s.*, t.title AS topic_title, t.slug AS topic_slug, t.target_level
               FROM subskills s
               JOIN topics t ON t.id = s.topic_id
               WHERE s.topic_id = ?
               ORDER BY s.sort_order ASC`
            : `SELECT s.*, t.title AS topic_title, t.slug AS topic_slug, t.target_level
               FROM subskills s
               JOIN topics t ON t.id = s.topic_id
               ORDER BY t.updated_at DESC, s.sort_order ASC`
        )
        .all(...(topicId ? [topicId] : [])) as Array<
        Parameters<typeof mapSubskillRow>[0] & {
          topic_title: string;
          topic_slug: string;
          target_level: number;
        }
      >;

      if (subskills.length === 0) return [];

      const activeCardsRows = db
        .prepare(
          topicId
            ? "SELECT * FROM flashcards WHERE topic_id = ? AND status = 'active'"
            : "SELECT * FROM flashcards WHERE status = 'active'"
        )
        .all(...(topicId ? [topicId] : [])) as RawFlashcardRow[];

      const turnRows = db
        .prepare(
          topicId
            ? `SELECT m.subskill_id, COUNT(*) AS cnt
               FROM messages m
               JOIN sessions s ON s.id = m.session_id
               WHERE s.topic_id = ? AND m.subskill_id IS NOT NULL
               GROUP BY m.subskill_id`
            : `SELECT m.subskill_id, COUNT(*) AS cnt
               FROM messages m
               WHERE m.subskill_id IS NOT NULL
               GROUP BY m.subskill_id`
        )
        .all(...(topicId ? [topicId] : [])) as Array<{
        subskill_id: string;
        cnt: number;
      }>;

      const entrySubRows = db
        .prepare(
          topicId
            ? `SELECT subskill_id, COUNT(DISTINCT entry_id) AS cnt
               FROM kb_entry_subskills
               WHERE topic_id = ?
               GROUP BY subskill_id`
            : `SELECT subskill_id, COUNT(DISTINCT entry_id) AS cnt
               FROM kb_entry_subskills
               GROUP BY subskill_id`
        )
        .all(...(topicId ? [topicId] : [])) as Array<{
        subskill_id: string;
        cnt: number;
      }>;

      const sugRows = db
        .prepare(
          topicId
            ? `SELECT subskill_id, COUNT(*) AS cnt
               FROM kb_suggestions
               WHERE topic_id = ? AND status = 'pending' AND subskill_id IS NOT NULL
               GROUP BY subskill_id`
            : `SELECT subskill_id, COUNT(*) AS cnt
               FROM kb_suggestions
               WHERE status = 'pending' AND subskill_id IS NOT NULL
               GROUP BY subskill_id`
        )
        .all(...(topicId ? [topicId] : [])) as Array<{
        subskill_id: string;
        cnt: number;
      }>;

      const cardsBySubskill = new Map<string, FlashcardRecord[]>();
      for (const row of activeCardsRows) {
        const list = cardsBySubskill.get(row.subskill_id) ?? [];
        list.push(mapFlashcardRow(row));
        cardsBySubskill.set(row.subskill_id, list);
      }

      const turnsBySubskill = new Map(
        turnRows.map((r) => [r.subskill_id, Number(r.cnt ?? 0)])
      );
      const entriesBySubskill = new Map(
        entrySubRows.map((r) => [r.subskill_id, Number(r.cnt ?? 0)])
      );
      const suggestionsBySubskill = new Map(
        sugRows.map((r) => [r.subskill_id, Number(r.cnt ?? 0)])
      );

      return subskills.map((s) => {
        const mapped = mapSubskillRow(s);
        return {
          topicId: mapped.topicId,
          topicTitle: s.topic_title,
          topicSlug: s.topic_slug,
          subskillId: mapped.id,
          subskillTitle: mapped.title,
          sortOrder: mapped.sortOrder,
          level: mapped.level,
          targetLevel: s.target_level,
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
      const tx = db.transaction(() => {
        const existing = input.id
          ? (db
              .prepare("SELECT * FROM kb_entries WHERE id = ?")
              .get(input.id) as RawKbEntryRow | undefined)
          : undefined;

        const entryId = existing?.id ?? input.id ?? randomUUID();
        const slug = existing
          ? input.slug
            ? generateUniqueKbEntrySlug(db, input.slug, entryId)
            : existing.slug
          : generateUniqueKbEntrySlug(db, input.slug ?? input.title, entryId);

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
          input.confidence ?? existing?.confidence ?? 0.85;
        const sourceSessionIdsJson =
          input.sourceSessionIdsJson ??
          existing?.source_session_ids_json ??
          "[]";
        const sourceCardIdsJson =
          input.sourceCardIdsJson ?? existing?.source_card_ids_json ?? "[]";
        const userEdited =
          input.userEdited !== undefined
            ? input.userEdited
            : existing
              ? existing.user_edited === 1
              : false;
        const lastSynthesizedAt =
          input.lastSynthesizedAt !== undefined
            ? input.lastSynthesizedAt
            : existing?.last_synthesized_at ?? now;

        if (existing) {
          db.prepare(`
            INSERT INTO kb_entry_revisions (
              id, entry_id, trigger_type, change_summary, snapshot_title,
              snapshot_short_description, snapshot_body_json, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
          `).run(
            randomUUID(),
            existing.id,
            input.revisionTrigger ?? (userEdited ? "user_edit" : "ai_merge"),
            input.changeSummary ?? "KB entry regenerated",
            existing.title,
            existing.short_description,
            existing.body_json,
            now
          );

          db.prepare(`
            UPDATE kb_entries
            SET topic_id = ?, entry_type = ?, subtype = ?, slug = ?, title = ?,
                short_description = ?, applies_to_json = ?, body_json = ?,
                search_text = ?, status = ?, confidence = ?,
                source_session_ids_json = ?, source_card_ids_json = ?,
                user_edited = ?, last_synthesized_at = ?, updated_at = ?
            WHERE id = ?
          `).run(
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
            existing.id
          );
        } else {
          db.prepare(`
            INSERT INTO kb_entries (
              id, topic_id, entry_type, subtype, slug, title, short_description,
              applies_to_json, body_json, search_text, status, confidence,
              source_session_ids_json, source_card_ids_json, user_edited,
              last_synthesized_at, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          `).run(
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
            now
          );
        }

        if (input.subskillLinks) {
          if (!input.mergeSubskillLinks) {
            db.prepare("DELETE FROM kb_entry_subskills WHERE entry_id = ?").run(
              entryId
            );
          }
          const insertSub = db.prepare(`
            INSERT INTO kb_entry_subskills (entry_id, subskill_id, topic_id, sort_order)
            VALUES (?, ?, ?, ?)
            ON CONFLICT(entry_id, subskill_id) DO UPDATE SET
              topic_id = excluded.topic_id,
              sort_order = excluded.sort_order
          `);
          for (const link of input.subskillLinks) {
            insertSub.run(
              entryId,
              link.subskillId,
              link.topicId,
              link.sortOrder ?? 0
            );
          }
        }

        if (input.outgoingLinks) {
          db.prepare(
            "DELETE FROM kb_entry_links WHERE from_entry_id = ?"
          ).run(entryId);
          const insertLink = db.prepare(`
            INSERT INTO kb_entry_links (from_entry_id, to_entry_id, relation)
            VALUES (?, ?, ?)
            ON CONFLICT(from_entry_id, to_entry_id, relation) DO NOTHING
          `);
          for (const link of input.outgoingLinks) {
            if (link.toEntryId !== entryId) {
              insertLink.run(entryId, link.toEntryId, link.relation);
            }
          }
        }

        const saved = db
          .prepare("SELECT * FROM kb_entries WHERE id = ?")
          .get(entryId) as RawKbEntryRow;
        return mapKbEntryRow(saved);
      });
      return tx();
    },

    async listKbEntries(
      filter: ListKbEntriesFilter = {}
    ): Promise<KbEntryRecord[]> {
      const clauses: string[] = [];
      const params: unknown[] = [];
      if (filter.entryType) {
        clauses.push("e.entry_type = ?");
        params.push(filter.entryType);
      }
      if (filter.status) {
        clauses.push("e.status = ?");
        params.push(filter.status);
      }
      if (filter.topicId) {
        clauses.push(
          "(e.topic_id = ? OR EXISTS (SELECT 1 FROM kb_entry_subskills ks WHERE ks.entry_id = e.id AND ks.topic_id = ?))"
        );
        params.push(filter.topicId, filter.topicId);
      }
      if (filter.subskillId) {
        clauses.push(
          "EXISTS (SELECT 1 FROM kb_entry_subskills ks2 WHERE ks2.entry_id = e.id AND ks2.subskill_id = ?)"
        );
        params.push(filter.subskillId);
      }
      const whereSql =
        clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
      const limit = filter.limit ?? 200;
      params.push(limit);

      const rows = db
        .prepare(
          `SELECT e.* FROM kb_entries e ${whereSql} ORDER BY e.updated_at DESC LIMIT ?`
        )
        .all(...params) as RawKbEntryRow[];
      return rows.map(mapKbEntryRow);
    },

    async getKbEntryById(id: string): Promise<KbEntryRecord | null> {
      const row = db
        .prepare("SELECT * FROM kb_entries WHERE id = ?")
        .get(id) as RawKbEntryRow | undefined;
      return row ? mapKbEntryRow(row) : null;
    },

    async getKbEntryBySlug(slug: string): Promise<KbEntryRecord | null> {
      const row = db
        .prepare("SELECT * FROM kb_entries WHERE slug = ?")
        .get(slug) as RawKbEntryRow | undefined;
      return row ? mapKbEntryRow(row) : null;
    },

    async deleteKbEntry(entryId: string): Promise<boolean> {
      const res = db
        .prepare("DELETE FROM kb_entries WHERE id = ?")
        .run(entryId);
      return res.changes > 0;
    },

    async listKbEntrySubskills(
      filter: { entryId?: string; topicId?: string; subskillId?: string } = {}
    ): Promise<KbEntrySubskillRecord[]> {
      const clauses: string[] = [];
      const params: unknown[] = [];
      if (filter.entryId) {
        clauses.push("entry_id = ?");
        params.push(filter.entryId);
      }
      if (filter.topicId) {
        clauses.push("topic_id = ?");
        params.push(filter.topicId);
      }
      if (filter.subskillId) {
        clauses.push("subskill_id = ?");
        params.push(filter.subskillId);
      }
      const whereSql =
        clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
      const rows = db
        .prepare(
          `SELECT * FROM kb_entry_subskills ${whereSql} ORDER BY sort_order ASC`
        )
        .all(...params) as Array<{
        entry_id: string;
        subskill_id: string;
        topic_id: string;
        sort_order: number;
      }>;
      return rows.map((r) => ({
        entryId: r.entry_id,
        subskillId: r.subskill_id,
        topicId: r.topic_id,
        sortOrder: r.sort_order,
      }));
    },

    async listKbEntryLinks(entryId: string): Promise<KbEntryLinkRecord[]> {
      const rows = db
        .prepare(
          "SELECT * FROM kb_entry_links WHERE from_entry_id = ? OR to_entry_id = ?"
        )
        .all(entryId, entryId) as Array<{
        from_entry_id: string;
        to_entry_id: string;
        relation: KbLinkRelation;
      }>;
      return rows.map((r) => ({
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
      const tx = db.transaction(() => {
        const existingPending = db
          .prepare(
            "SELECT * FROM kb_suggestions WHERE topic_id = ? AND status = 'pending'"
          )
          .all(first.topicId) as Array<
          Parameters<typeof mapKbSuggestionRow>[0]
        >;

        const insertStmt = db.prepare(`
          INSERT INTO kb_suggestions (
            id, topic_id, subskill_id, entry_type, subtype, target_entry_id,
            proposed_title, rationale, status, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)
        `);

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
          insertStmt.run(
            id,
            item.topicId,
            item.subskillId ?? null,
            item.entryType,
            item.subtype ?? null,
            item.targetEntryId ?? null,
            item.proposedTitle.trim(),
            item.rationale.trim(),
            now,
            now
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
      return tx();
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
        clauses.push("topic_id = ?");
        params.push(filter.topicId);
      }
      if (filter.subskillId) {
        clauses.push("subskill_id = ?");
        params.push(filter.subskillId);
      }
      if (filter.status) {
        clauses.push("status = ?");
        params.push(filter.status);
      }
      const whereSql =
        clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
      const rows = db
        .prepare(
          `SELECT * FROM kb_suggestions ${whereSql} ORDER BY created_at DESC LIMIT 200`
        )
        .all(...params) as Array<Parameters<typeof mapKbSuggestionRow>[0]>;
      return rows.map(mapKbSuggestionRow);
    },

    async getKbSuggestionById(id: string): Promise<KbSuggestionRecord | null> {
      const row = db
        .prepare("SELECT * FROM kb_suggestions WHERE id = ?")
        .get(id) as Parameters<typeof mapKbSuggestionRow>[0] | undefined;
      return row ? mapKbSuggestionRow(row) : null;
    },

    async updateKbSuggestionStatus(
      id: string,
      status: KbSuggestionStatus,
      targetEntryId?: string | null
    ): Promise<KbSuggestionRecord | null> {
      const now = new Date().toISOString();
      if (targetEntryId !== undefined) {
        db.prepare(
          "UPDATE kb_suggestions SET status = ?, target_entry_id = ?, updated_at = ? WHERE id = ?"
        ).run(status, targetEntryId, now, id);
      } else {
        db.prepare(
          "UPDATE kb_suggestions SET status = ?, updated_at = ? WHERE id = ?"
        ).run(status, now, id);
      }
      const row = db
        .prepare("SELECT * FROM kb_suggestions WHERE id = ?")
        .get(id) as Parameters<typeof mapKbSuggestionRow>[0] | undefined;
      return row ? mapKbSuggestionRow(row) : null;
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

      const scopeClauses: string[] = [];
      const scopeParams: unknown[] = [];
      if (options.entryType) {
        scopeClauses.push("e.entry_type = ?");
        scopeParams.push(options.entryType);
      }
      if (options.topicId) {
        scopeClauses.push(
          "(e.topic_id = ? OR EXISTS (SELECT 1 FROM kb_entry_subskills ks WHERE ks.entry_id = e.id AND ks.topic_id = ?))"
        );
        scopeParams.push(options.topicId, options.topicId);
      }
      const scopeSql =
        scopeClauses.length > 0 ? `AND ${scopeClauses.join(" AND ")}` : "";

      if (parsed.isSymbolOnly) {
        const rows = db
          .prepare(`
            SELECT e.id AS entry_id, e.entry_type, e.subtype, e.slug, e.title,
                   e.short_description, e.topic_id, e.search_text
            FROM kb_entries e
            WHERE (e.title LIKE ? ESCAPE '\\'
                OR e.short_description LIKE ? ESCAPE '\\'
                OR e.applies_to_json LIKE ? ESCAPE '\\'
                OR e.search_text LIKE ? ESCAPE '\\')
              ${scopeSql}
            ORDER BY e.updated_at DESC
            LIMIT ?
          `)
          .all(
            parsed.escapedLikePattern,
            parsed.escapedLikePattern,
            parsed.escapedLikePattern,
            parsed.escapedLikePattern,
            ...scopeParams,
            limit
          ) as Array<{
          entry_id: string;
          entry_type: KbEntryType;
          subtype: KbEntrySubtype | null;
          slug: string;
          title: string;
          short_description: string;
          topic_id: string | null;
          search_text: string;
        }>;
        return rows.map((row) => ({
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

      const rawTerms = parsed.raw
        .trim()
        .split(/\s+/)
        .map((t) => t.replace(/[^A-Za-z0-9_./:-]/g, ""))
        .filter((t) => t.length >= 2);
      const matchTerms = rawTerms.length > 0 ? rawTerms : parsed.exactTokens;
      if (matchTerms.length === 0) {
        return [];
      }

      const ftsExpr = matchTerms
        .map((t) => `"${t.replace(/"/g, '""')}"*`)
        .join(" OR ");

      const ftsRows = db
        .prepare(`
          SELECT
            e.id AS entry_id,
            e.entry_type,
            e.subtype,
            e.slug,
            e.title,
            e.short_description,
            e.topic_id,
            e.search_text,
            -bm25(kb_entries_fts, 4.0, 2.5, 1.0) AS rank_score
          FROM kb_entries_fts f
          JOIN kb_entries e ON e.id = f.entry_id
          WHERE kb_entries_fts MATCH ?
            ${scopeSql}
          ORDER BY rank_score DESC
          LIMIT ?
        `)
        .all(ftsExpr, ...scopeParams, limit) as Array<{
        entry_id: string;
        entry_type: KbEntryType;
        subtype: KbEntrySubtype | null;
        slug: string;
        title: string;
        short_description: string;
        topic_id: string | null;
        search_text: string;
        rank_score: number;
      }>;

      return ftsRows.map((row) => ({
        entryId: row.entry_id,
        entryType: row.entry_type,
        subtype: row.subtype,
        slug: row.slug,
        title: row.title,
        shortDescription: row.short_description,
        topicId: row.topic_id,
        snippet: buildSnippet(row.short_description || row.search_text),
        score: Number(row.rank_score ?? 1),
      }));
    },

    async exportSnapshot(): Promise<SkillingSnapshot> {
      const topics = (
        db.prepare("SELECT * FROM topics ORDER BY created_at ASC").all() as Array<{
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
        }>
      ).map((r) => ({
        id: r.id,
        slug: r.slug,
        title: r.title,
        description: r.description,
        targetLevel: r.target_level,
        tutorPhase: r.tutor_phase,
        currentSubskillId: r.current_subskill_id,
        difficultyBias: r.difficulty_bias,
        createdAt: r.created_at,
        updatedAt: r.updated_at,
      }));

      const subskills = (
        db
          .prepare("SELECT * FROM subskills ORDER BY topic_id ASC, sort_order ASC")
          .all() as Array<Parameters<typeof mapSubskillRow>[0]>
      ).map(mapSubskillRow);

      const sessions = (
        db.prepare("SELECT * FROM sessions ORDER BY started_at ASC").all() as Array<{
          id: string;
          topic_id: string;
          status: SessionStatus;
          focus_subskill_id: string | null;
          last_extracted_message_id: string | null;
          summary_markdown: string | null;
          started_at: string;
          closed_at: string | null;
        }>
      ).map((r) => ({
        id: r.id,
        topicId: r.topic_id,
        status: r.status,
        focusSubskillId: r.focus_subskill_id,
        lastExtractedMessageId: r.last_extracted_message_id,
        summaryMarkdown: r.summary_markdown,
        startedAt: r.started_at,
        closedAt: r.closed_at,
      }));

      const messages = (
        db
          .prepare("SELECT * FROM messages ORDER BY session_id ASC, seq ASC")
          .all() as Array<{
          id: string;
          session_id: string;
          seq: number;
          role: "user" | "assistant" | "system";
          content: string;
          subskill_id: string | null;
          tutor_phase: TutorPhase | null;
          metadata_json: string | null;
          created_at: string;
        }>
      ).map((r) => ({
        id: r.id,
        sessionId: r.session_id,
        seq: r.seq,
        role: r.role,
        content: r.content,
        subskillId: r.subskill_id,
        tutorPhase: r.tutor_phase,
        metadataJson: r.metadata_json,
        createdAt: r.created_at,
      }));

      const misconceptions = (
        db
          .prepare("SELECT * FROM misconceptions ORDER BY created_at ASC")
          .all() as Array<{
          id: string;
          topic_id: string;
          subskill_id: string;
          session_id: string;
          description: string;
          resolved: number;
          created_at: string;
          resolved_at: string | null;
        }>
      ).map((r) => ({
        id: r.id,
        topicId: r.topic_id,
        subskillId: r.subskill_id,
        sessionId: r.session_id,
        description: r.description,
        resolved: r.resolved === 1,
        createdAt: r.created_at,
        resolvedAt: r.resolved_at,
      }));

      const flashcards = (
        db
          .prepare("SELECT * FROM flashcards ORDER BY created_at ASC")
          .all() as Array<{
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
        }>
      ).map((r) => ({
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
        stability: r.stability,
        difficulty: r.difficulty,
        elapsedDays: r.elapsed_days,
        scheduledDays: r.scheduled_days,
        reps: r.reps,
        lapses: r.lapses,
        consecutiveCorrect: r.consecutive_correct,
        lastReviewAt: r.last_review_at,
        createdAt: r.created_at,
        updatedAt: r.updated_at,
      }));

      const cardReviews = (
        db
          .prepare("SELECT * FROM card_reviews ORDER BY reviewed_at ASC")
          .all() as Array<{
          id: string;
          flashcard_id: string;
          rating: 1 | 2 | 3 | 4;
          elapsed_ms: number | null;
          state_before: FsrsState;
          state_after: FsrsState;
          stability_after: number;
          difficulty_after: number;
          reviewed_at: string;
        }>
      ).map((r) => ({
        id: r.id,
        flashcardId: r.flashcard_id,
        rating: r.rating,
        elapsedMs: r.elapsed_ms,
        stateBefore: r.state_before,
        stateAfter: r.state_after,
        stabilityAfter: r.stability_after,
        difficultyAfter: r.difficulty_after,
        reviewedAt: r.reviewed_at,
      }));

      const kbEntries = (
        db
          .prepare("SELECT * FROM kb_entries ORDER BY created_at ASC")
          .all() as RawKbEntryRow[]
      ).map(mapKbEntryRow);

      const kbEntrySubskills = (
        db
          .prepare(
            "SELECT * FROM kb_entry_subskills ORDER BY entry_id ASC, sort_order ASC"
          )
          .all() as Array<{
          entry_id: string;
          subskill_id: string;
          topic_id: string;
          sort_order: number;
        }>
      ).map((r) => ({
        entryId: r.entry_id,
        subskillId: r.subskill_id,
        topicId: r.topic_id,
        sortOrder: r.sort_order,
      }));

      const kbEntryLinks = (
        db
          .prepare(
            "SELECT * FROM kb_entry_links ORDER BY from_entry_id ASC, to_entry_id ASC"
          )
          .all() as Array<{
          from_entry_id: string;
          to_entry_id: string;
          relation: KbLinkRelation;
        }>
      ).map((r) => ({
        fromEntryId: r.from_entry_id,
        toEntryId: r.to_entry_id,
        relation: r.relation,
      }));

      const kbEntryRevisions = (
        db
          .prepare("SELECT * FROM kb_entry_revisions ORDER BY created_at ASC")
          .all() as Array<{
          id: string;
          entry_id: string;
          trigger_type: KbRevisionTrigger;
          change_summary: string;
          snapshot_title: string;
          snapshot_short_description: string;
          snapshot_body_json: string;
          created_at: string;
        }>
      ).map((r) => ({
        id: r.id,
        entryId: r.entry_id,
        triggerType: r.trigger_type,
        changeSummary: r.change_summary,
        snapshotTitle: r.snapshot_title,
        snapshotShortDescription: r.snapshot_short_description,
        snapshotBodyJson: r.snapshot_body_json,
        createdAt: r.created_at,
      }));

      const kbSuggestions = (
        db
          .prepare("SELECT * FROM kb_suggestions ORDER BY created_at ASC")
          .all() as Array<Parameters<typeof mapKbSuggestionRow>[0]>
      ).map(mapKbSuggestionRow);

      const appSettings = stripSecretSettings(
        (
          db
            .prepare(
              "SELECT key, value_json, updated_at FROM app_settings WHERE key NOT LIKE 'api_key_%' ORDER BY key ASC"
            )
            .all() as Array<{
            key: string;
            value_json: string;
            updated_at: string;
          }>
        ).map((r) => ({
          key: r.key,
          valueJson: r.value_json,
          updatedAt: r.updated_at,
        }))
      );

      return {
        version: 2,
        exportedAt: new Date().toISOString(),
        topics,
        subskills,
        sessions,
        messages,
        misconceptions,
        flashcards,
        cardReviews,
        kbEntries,
        kbEntrySubskills,
        kbEntryLinks,
        kbEntryRevisions,
        kbSuggestions,
        appSettings,
      };
    },

    async importSnapshot(snapshot: SkillingSnapshot): Promise<void> {
      const safeSettings = stripSecretSettings(snapshot.appSettings);
      const tx = db.transaction(() => {
        db.exec(`
          DELETE FROM kb_suggestions;
          DELETE FROM kb_entry_revisions;
          DELETE FROM kb_entry_links;
          DELETE FROM kb_entry_subskills;
          DELETE FROM kb_entries;
          DELETE FROM card_reviews;
          DELETE FROM flashcards;
          DELETE FROM misconceptions;
          DELETE FROM messages;
          DELETE FROM sessions;
          DELETE FROM subskills;
          DELETE FROM topics;
          DELETE FROM app_settings WHERE key NOT LIKE 'api_key_%';
        `);

        const insertTopic = db.prepare(`
          INSERT INTO topics (
            id, slug, title, description, target_level, tutor_phase,
            current_subskill_id, difficulty_bias, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `);
        for (const t of snapshot.topics) {
          insertTopic.run(
            t.id,
            t.slug,
            t.title,
            t.description,
            t.targetLevel,
            t.tutorPhase,
            t.currentSubskillId,
            t.difficultyBias,
            t.createdAt,
            t.updatedAt
          );
        }

        const insertSubskill = db.prepare(`
          INSERT INTO subskills (
            id, topic_id, parent_subskill_id, sort_order, title, level,
            independent_checks, unprompted_recall_passed, kb_status, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `);
        for (const s of snapshot.subskills) {
          insertSubskill.run(
            s.id,
            s.topicId,
            null,
            s.sortOrder,
            s.title,
            s.level,
            s.independentChecks,
            s.unpromptedRecallPassed ? 1 : 0,
            s.kbStatus,
            s.updatedAt
          );
        }
        const updateSubskillParent = db.prepare(
          "UPDATE subskills SET parent_subskill_id = ? WHERE id = ?"
        );
        for (const s of snapshot.subskills) {
          if (s.parentSubskillId) {
            updateSubskillParent.run(s.parentSubskillId, s.id);
          }
        }

        const insertSession = db.prepare(`
          INSERT INTO sessions (
            id, topic_id, status, focus_subskill_id, last_extracted_message_id,
            summary_markdown, started_at, closed_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        `);
        for (const s of snapshot.sessions) {
          insertSession.run(
            s.id,
            s.topicId,
            s.status,
            s.focusSubskillId,
            s.lastExtractedMessageId,
            s.summaryMarkdown,
            s.startedAt,
            s.closedAt
          );
        }

        const insertMessage = db.prepare(`
          INSERT INTO messages (
            id, session_id, seq, role, content, subskill_id, tutor_phase, metadata_json, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        `);
        for (const m of snapshot.messages) {
          insertMessage.run(
            m.id,
            m.sessionId,
            m.seq,
            m.role,
            m.content,
            m.subskillId,
            m.tutorPhase,
            m.metadataJson,
            m.createdAt
          );
        }

        const insertMisconception = db.prepare(`
          INSERT INTO misconceptions (
            id, topic_id, subskill_id, session_id, description, resolved, created_at, resolved_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        `);
        for (const m of snapshot.misconceptions) {
          insertMisconception.run(
            m.id,
            m.topicId,
            m.subskillId,
            m.sessionId,
            m.description,
            m.resolved ? 1 : 0,
            m.createdAt,
            m.resolvedAt
          );
        }

        const insertFlashcard = db.prepare(`
          INSERT INTO flashcards (
            id, topic_id, subskill_id, source_session_id, card_type, front, back,
            status, fsrs_state, due_at, stability, difficulty, elapsed_days,
            scheduled_days, reps, lapses, consecutive_correct, last_review_at,
            created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `);
        for (const f of snapshot.flashcards) {
          insertFlashcard.run(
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
            f.updatedAt
          );
        }

        const insertReview = db.prepare(`
          INSERT INTO card_reviews (
            id, flashcard_id, rating, elapsed_ms, state_before, state_after,
            stability_after, difficulty_after, reviewed_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        `);
        for (const r of snapshot.cardReviews) {
          insertReview.run(
            r.id,
            r.flashcardId,
            r.rating,
            r.elapsedMs,
            r.stateBefore,
            r.stateAfter,
            r.stabilityAfter,
            r.difficultyAfter,
            r.reviewedAt
          );
        }

        const insertEntry = db.prepare(`
          INSERT INTO kb_entries (
            id, topic_id, entry_type, subtype, slug, title, short_description,
            applies_to_json, body_json, search_text, status, confidence,
            source_session_ids_json, source_card_ids_json, user_edited,
            last_synthesized_at, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `);
        for (const e of snapshot.kbEntries) {
          insertEntry.run(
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
            e.updatedAt
          );
        }

        const insertEntrySubskill = db.prepare(`
          INSERT INTO kb_entry_subskills (entry_id, subskill_id, topic_id, sort_order)
          VALUES (?, ?, ?, ?)
        `);
        for (const s of snapshot.kbEntrySubskills) {
          insertEntrySubskill.run(s.entryId, s.subskillId, s.topicId, s.sortOrder);
        }

        const insertEntryLink = db.prepare(`
          INSERT INTO kb_entry_links (from_entry_id, to_entry_id, relation)
          VALUES (?, ?, ?)
        `);
        for (const l of snapshot.kbEntryLinks) {
          insertEntryLink.run(l.fromEntryId, l.toEntryId, l.relation);
        }

        const insertRevision = db.prepare(`
          INSERT INTO kb_entry_revisions (
            id, entry_id, trigger_type, change_summary, snapshot_title,
            snapshot_short_description, snapshot_body_json, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        `);
        for (const r of snapshot.kbEntryRevisions) {
          insertRevision.run(
            r.id,
            r.entryId,
            r.triggerType,
            r.changeSummary,
            r.snapshotTitle,
            r.snapshotShortDescription,
            r.snapshotBodyJson,
            r.createdAt
          );
        }

        const insertSuggestion = db.prepare(`
          INSERT INTO kb_suggestions (
            id, topic_id, subskill_id, entry_type, subtype, target_entry_id,
            proposed_title, rationale, status, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `);
        for (const sg of snapshot.kbSuggestions) {
          insertSuggestion.run(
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
            sg.updatedAt
          );
        }

        const upsertSetting = db.prepare(`
          INSERT INTO app_settings (key, value_json, updated_at)
          VALUES (?, ?, ?)
          ON CONFLICT(key) DO UPDATE SET
            value_json = excluded.value_json,
            updated_at = excluded.updated_at
        `);
        for (const setting of safeSettings) {
          upsertSetting.run(setting.key, setting.valueJson, setting.updatedAt);
        }
      });
      tx();
    },
  };
}

export async function openSqliteDataStore(
  explicitPath?: string
): Promise<DataStore> {
  const dbPath =
    explicitPath ??
    process.env.SKILLING_DB_PATH?.trim() ??
    path.resolve(process.cwd(), "data", "skilling.db");

  if (dbPath !== ":memory:") {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  }

  const { default: DatabaseCtor } = await import("better-sqlite3");
  const db = new DatabaseCtor(dbPath);
  if (dbPath !== ":memory:") {
    db.pragma("journal_mode = WAL");
  }
  db.pragma("foreign_keys = ON");
  db.pragma("busy_timeout = 5000");

  runMigrations(db);
  return createSqliteDataStore(db, { ownsConnection: true });
}
