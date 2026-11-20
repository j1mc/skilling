import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type Database from "better-sqlite3";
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
  FlashcardRecord,
  FlashcardWithContextRecord,
  KbArticleRecord,
  KbArticleSummaryRecord,
  KbRevisionWithSectionRecord,
  KbSectionRecord,
  KbSearchHit,
  ListFlashcardsFilter,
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
  UpsertKbArticleInput,
  UpsertKbSectionInput,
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

function mapKbArticleRow(row: {
  id: string;
  topic_id: string;
  slug: string;
  title: string;
  overview_markdown: string;
  updated_at: string;
}): KbArticleRecord {
  return {
    id: row.id,
    topicId: row.topic_id,
    slug: row.slug,
    title: row.title,
    overviewMarkdown: row.overview_markdown,
    updatedAt: row.updated_at,
  };
}

function mapKbSectionRow(row: {
  id: string;
  article_id: string;
  subskill_id: string | null;
  sort_order: number;
  title: string;
  body_markdown: string;
  pitfalls_markdown: string;
  source_session_ids_json: string;
  source_card_ids_json: string;
  user_edited: number;
  last_synthesized_at: string | null;
  updated_at: string;
}): KbSectionRecord {
  return {
    id: row.id,
    articleId: row.article_id,
    subskillId: row.subskill_id,
    sortOrder: row.sort_order,
    title: row.title,
    bodyMarkdown: row.body_markdown,
    pitfallsMarkdown: row.pitfalls_markdown,
    sourceSessionIdsJson: row.source_session_ids_json,
    sourceCardIdsJson: row.source_card_ids_json,
    userEdited: row.user_edited === 1,
    lastSynthesizedAt: row.last_synthesized_at,
    updatedAt: row.updated_at,
  };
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
    ) AS due_card_count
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
        .prepare("SELECT COUNT(*) AS count FROM kb_articles")
        .get() as { count: number };

      return {
        topicsCount: topicCounts.total ?? 0,
        activeTopicsCount: topicCounts.active ?? 0,
        masteredTopicsCount: topicCounts.mastered ?? 0,
        dueCardsCount: dueRow.count ?? 0,
        readyCohortsCount: cohortRow.count ?? 0,
        kbArticlesCount: kbRow.count ?? 0,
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

    async deleteTopic(topicId: string): Promise<boolean> {
      const res = db
        .prepare("DELETE FROM topics WHERE id = ?")
        .run(topicId);
      return res.changes > 0;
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

      const secRows = db
        .prepare(`
          SELECT ks.id AS section_id, ks.subskill_id, ka.slug AS article_slug
          FROM kb_sections ks
          JOIN kb_articles ka ON ka.id = ks.article_id
          WHERE ks.subskill_id IS NOT NULL
        `)
        .all() as Array<{
        section_id: string;
        subskill_id: string;
        article_slug: string;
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
      const secBySubskill = new Map(
        secRows.map((r) => [
          r.subskill_id,
          { sectionId: r.section_id, articleSlug: r.article_slug },
        ])
      );

      return subskills.map((s) => {
        const mapped = mapSubskillRow(s);
        const sec = secBySubskill.get(mapped.id);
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
          articleSlug: sec?.articleSlug ?? null,
          sectionId: sec?.sectionId ?? null,
          activeCards: cardsBySubskill.get(mapped.id) ?? [],
        };
      });
    },

    async upsertKbArticle(
      input: UpsertKbArticleInput
    ): Promise<KbArticleRecord> {
      const now = new Date().toISOString();
      const existing = db
        .prepare("SELECT * FROM kb_articles WHERE topic_id = ?")
        .get(input.topicId) as
        | {
            id: string;
            topic_id: string;
            slug: string;
            title: string;
            overview_markdown: string;
            updated_at: string;
          }
        | undefined;

      if (existing) {
        const overview = input.overviewMarkdown ?? existing.overview_markdown;
        db.prepare(`
          UPDATE kb_articles
          SET slug = ?, title = ?, overview_markdown = ?, updated_at = ?
          WHERE id = ?
        `).run(input.slug, input.title, overview, now, existing.id);
        return {
          id: existing.id,
          topicId: existing.topic_id,
          slug: input.slug,
          title: input.title,
          overviewMarkdown: overview,
          updatedAt: now,
        };
      }

      const id = input.id ?? randomUUID();
      const overview = input.overviewMarkdown ?? "";
      db.prepare(`
        INSERT INTO kb_articles (id, topic_id, slug, title, overview_markdown, updated_at)
        VALUES (?, ?, ?, ?, ?, ?)
      `).run(id, input.topicId, input.slug, input.title, overview, now);

      return {
        id,
        topicId: input.topicId,
        slug: input.slug,
        title: input.title,
        overviewMarkdown: overview,
        updatedAt: now,
      };
    },

    async listKbArticleSummaries(): Promise<KbArticleSummaryRecord[]> {
      const rows = db
        .prepare(`
          SELECT
            a.*,
            (SELECT COUNT(*) FROM kb_sections ks WHERE ks.article_id = a.id) AS section_count,
            (SELECT COUNT(*) FROM subskills s WHERE s.topic_id = a.topic_id AND s.kb_status = 'migrated') AS migrated_subskill_count,
            (SELECT COUNT(*) FROM subskills s WHERE s.topic_id = a.topic_id) AS total_subskill_count
          FROM kb_articles a
          ORDER BY a.updated_at DESC
        `)
        .all() as Array<
        Parameters<typeof mapKbArticleRow>[0] & {
          section_count: number;
          migrated_subskill_count: number;
          total_subskill_count: number;
        }
      >;

      return rows.map((r) => ({
        ...mapKbArticleRow(r),
        sectionCount: Number(r.section_count ?? 0),
        migratedSubskillCount: Number(r.migrated_subskill_count ?? 0),
        totalSubskillCount: Number(r.total_subskill_count ?? 0),
      }));
    },

    async getKbArticleBySlug(
      slug: string
    ): Promise<{ article: KbArticleRecord; sections: KbSectionRecord[] } | null> {
      const row = db
        .prepare("SELECT * FROM kb_articles WHERE slug = ?")
        .get(slug) as Parameters<typeof mapKbArticleRow>[0] | undefined;
      if (!row) return null;
      const secRows = db
        .prepare(
          "SELECT * FROM kb_sections WHERE article_id = ? ORDER BY sort_order ASC, updated_at ASC"
        )
        .all(row.id) as Array<Parameters<typeof mapKbSectionRow>[0]>;
      return {
        article: mapKbArticleRow(row),
        sections: secRows.map(mapKbSectionRow),
      };
    },

    async getKbArticleByTopicId(
      topicId: string
    ): Promise<{ article: KbArticleRecord; sections: KbSectionRecord[] } | null> {
      const row = db
        .prepare("SELECT * FROM kb_articles WHERE topic_id = ?")
        .get(topicId) as Parameters<typeof mapKbArticleRow>[0] | undefined;
      if (!row) return null;
      const secRows = db
        .prepare(
          "SELECT * FROM kb_sections WHERE article_id = ? ORDER BY sort_order ASC, updated_at ASC"
        )
        .all(row.id) as Array<Parameters<typeof mapKbSectionRow>[0]>;
      return {
        article: mapKbArticleRow(row),
        sections: secRows.map(mapKbSectionRow),
      };
    },

    async getKbSectionById(sectionId: string): Promise<KbSectionRecord | null> {
      const row = db
        .prepare("SELECT * FROM kb_sections WHERE id = ?")
        .get(sectionId) as Parameters<typeof mapKbSectionRow>[0] | undefined;
      return row ? mapKbSectionRow(row) : null;
    },

    async upsertKbSection(
      input: UpsertKbSectionInput
    ): Promise<KbSectionRecord> {
      const now = new Date().toISOString();
      const tx = db.transaction(() => {
        const existing = input.id
          ? (db
              .prepare("SELECT * FROM kb_sections WHERE id = ?")
              .get(input.id) as
              | {
                  id: string;
                  article_id: string;
                  subskill_id: string | null;
                  sort_order: number;
                  title: string;
                  body_markdown: string;
                  pitfalls_markdown: string;
                  source_session_ids_json: string;
                  source_card_ids_json: string;
                  user_edited: number;
                  last_synthesized_at: string | null;
                  updated_at: string;
                }
              | undefined)
          : undefined;

        if (existing) {
          db.prepare(`
            INSERT INTO kb_revisions (
              id, section_id, trigger_type, change_summary, snapshot_title,
              snapshot_body_markdown, snapshot_pitfalls_markdown, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
          `).run(
            randomUUID(),
            existing.id,
            input.revisionTrigger ?? (input.userEdited ? "user_edit" : "ai_merge"),
            input.changeSummary ?? "Section updated",
            existing.title,
            existing.body_markdown,
            existing.pitfalls_markdown,
            now
          );

          const pitfalls = input.pitfallsMarkdown ?? existing.pitfalls_markdown;
          const sortOrder = input.sortOrder ?? existing.sort_order;
          const subskillId =
            input.subskillId !== undefined
              ? input.subskillId
              : existing.subskill_id;
          const sourceSessionIdsJson =
            input.sourceSessionIdsJson ?? existing.source_session_ids_json;
          const sourceCardIdsJson =
            input.sourceCardIdsJson ?? existing.source_card_ids_json;
          const userEdited =
            input.userEdited !== undefined
              ? input.userEdited
              : existing.user_edited === 1;
          const lastSynthesizedAt =
            input.lastSynthesizedAt !== undefined
              ? input.lastSynthesizedAt
              : existing.last_synthesized_at;

          db.prepare(`
            UPDATE kb_sections
            SET subskill_id = ?, sort_order = ?, title = ?, body_markdown = ?,
                pitfalls_markdown = ?, source_session_ids_json = ?, source_card_ids_json = ?,
                user_edited = ?, last_synthesized_at = ?, updated_at = ?
            WHERE id = ?
          `).run(
            subskillId,
            sortOrder,
            input.title,
            input.bodyMarkdown,
            pitfalls,
            sourceSessionIdsJson,
            sourceCardIdsJson,
            userEdited ? 1 : 0,
            lastSynthesizedAt,
            now,
            existing.id
          );

          const updated = db
            .prepare("SELECT * FROM kb_sections WHERE id = ?")
            .get(existing.id) as Parameters<typeof mapKbSectionRow>[0];
          return mapKbSectionRow(updated);
        }

        const id = input.id ?? randomUUID();
        const pitfalls = input.pitfallsMarkdown ?? "";
        const sortOrder = input.sortOrder ?? 0;
        const subskillId = input.subskillId ?? null;
        const sourceSessionIdsJson = input.sourceSessionIdsJson ?? "[]";
        const sourceCardIdsJson = input.sourceCardIdsJson ?? "[]";
        const userEdited = input.userEdited ?? false;
        const lastSynthesizedAt = input.lastSynthesizedAt ?? null;

        db.prepare(`
          INSERT INTO kb_sections (
            id, article_id, subskill_id, sort_order, title, body_markdown,
            pitfalls_markdown, source_session_ids_json, source_card_ids_json,
            user_edited, last_synthesized_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          id,
          input.articleId,
          subskillId,
          sortOrder,
          input.title,
          input.bodyMarkdown,
          pitfalls,
          sourceSessionIdsJson,
          sourceCardIdsJson,
          userEdited ? 1 : 0,
          lastSynthesizedAt,
          now
        );

        const inserted = db
          .prepare("SELECT * FROM kb_sections WHERE id = ?")
          .get(id) as Parameters<typeof mapKbSectionRow>[0];
        return mapKbSectionRow(inserted);
      });
      return tx();
    },

    async deleteKbSection(sectionId: string): Promise<boolean> {
      const res = db
        .prepare("DELETE FROM kb_sections WHERE id = ?")
        .run(sectionId);
      return res.changes > 0;
    },

    async listKbRevisionsByArticle(
      articleId: string
    ): Promise<KbRevisionWithSectionRecord[]> {
      const rows = db
        .prepare(`
          SELECT r.*, s.title AS section_title
          FROM kb_revisions r
          JOIN kb_sections s ON s.id = r.section_id
          WHERE s.article_id = ?
          ORDER BY r.created_at DESC
          LIMIT 100
        `)
        .all(articleId) as Array<{
        id: string;
        section_id: string;
        section_title: string;
        trigger_type: KbRevisionTrigger;
        change_summary: string;
        snapshot_title: string;
        snapshot_body_markdown: string;
        snapshot_pitfalls_markdown: string;
        created_at: string;
      }>;
      return rows.map((r) => ({
        id: r.id,
        sectionId: r.section_id,
        sectionTitle: r.section_title,
        triggerType: r.trigger_type,
        changeSummary: r.change_summary,
        snapshotTitle: r.snapshot_title,
        snapshotBodyMarkdown: r.snapshot_body_markdown,
        snapshotPitfallsMarkdown: r.snapshot_pitfalls_markdown,
        createdAt: r.created_at,
      }));
    },

    async restoreKbRevision(
      sectionId: string,
      revisionId: string
    ): Promise<KbSectionRecord | null> {
      const now = new Date().toISOString();
      const tx = db.transaction(() => {
        const rev = db
          .prepare(
            "SELECT * FROM kb_revisions WHERE id = ? AND section_id = ?"
          )
          .get(revisionId, sectionId) as
          | {
              id: string;
              section_id: string;
              snapshot_title: string;
              snapshot_body_markdown: string;
              snapshot_pitfalls_markdown: string;
            }
          | undefined;
        const sec = db
          .prepare("SELECT * FROM kb_sections WHERE id = ?")
          .get(sectionId) as
          | {
              id: string;
              title: string;
              body_markdown: string;
              pitfalls_markdown: string;
            }
          | undefined;
        if (!rev || !sec) return null;

        db.prepare(`
          INSERT INTO kb_revisions (
            id, section_id, trigger_type, change_summary, snapshot_title,
            snapshot_body_markdown, snapshot_pitfalls_markdown, created_at
          ) VALUES (?, ?, 'restore', ?, ?, ?, ?, ?)
        `).run(
          randomUUID(),
          sectionId,
          `Restored revision ${revisionId}`,
          sec.title,
          sec.body_markdown,
          sec.pitfalls_markdown,
          now
        );

        db.prepare(`
          UPDATE kb_sections
          SET title = ?, body_markdown = ?, pitfalls_markdown = ?, updated_at = ?
          WHERE id = ?
        `).run(
          rev.snapshot_title,
          rev.snapshot_body_markdown,
          rev.snapshot_pitfalls_markdown,
          now,
          sectionId
        );

        const updated = db
          .prepare("SELECT * FROM kb_sections WHERE id = ?")
          .get(sectionId) as Parameters<typeof mapKbSectionRow>[0];
        return mapKbSectionRow(updated);
      });
      return tx();
    },

    async searchKb(query: string, limit = 20): Promise<KbSearchHit[]> {
      const parsed = parseSearchQuery(query);
      if (!parsed.raw.trim()) {
        return [];
      }

      if (parsed.isSymbolOnly) {
        const likeRows = db
          .prepare(`
            SELECT
              'section' AS doc_kind,
              a.id AS article_id,
              a.slug AS article_slug,
              a.title AS article_title,
              s.id AS section_id,
              s.title AS section_title,
              s.body_markdown AS body_text
            FROM kb_sections s
            JOIN kb_articles a ON a.id = s.article_id
            WHERE s.title LIKE ? ESCAPE '\\'
               OR s.body_markdown LIKE ? ESCAPE '\\'
               OR s.pitfalls_markdown LIKE ? ESCAPE '\\'
               OR a.title LIKE ? ESCAPE '\\'
            UNION ALL
            SELECT
              'overview' AS doc_kind,
              a.id AS article_id,
              a.slug AS article_slug,
              a.title AS article_title,
              NULL AS section_id,
              NULL AS section_title,
              a.overview_markdown AS body_text
            FROM kb_articles a
            WHERE a.title LIKE ? ESCAPE '\\'
               OR a.overview_markdown LIKE ? ESCAPE '\\'
            LIMIT ?
          `)
          .all(
            parsed.escapedLikePattern,
            parsed.escapedLikePattern,
            parsed.escapedLikePattern,
            parsed.escapedLikePattern,
            parsed.escapedLikePattern,
            parsed.escapedLikePattern,
            limit
          ) as Array<{
          doc_kind: "section" | "overview";
          article_id: string;
          article_slug: string;
          article_title: string;
          section_id: string | null;
          section_title: string | null;
          body_text: string;
        }>;

        return likeRows.map((row) => ({
          docKind: row.doc_kind,
          articleId: row.article_id,
          articleSlug: row.article_slug,
          articleTitle: row.article_title,
          sectionId: row.section_id,
          sectionTitle: row.section_title,
          snippet: buildSnippet(row.body_text),
          score: 1,
        }));
      }

      const rawTerms = parsed.raw
        .trim()
        .split(/\s+/)
        .map((t) => t.replace(/[^A-Za-z0-9_-]/g, ""))
        .filter((t) => t.length >= 2);
      const matchTerms =
        rawTerms.length > 0
          ? rawTerms
          : parsed.exactTokens;
      if (matchTerms.length === 0) {
        return [];
      }

      const ftsExpr = matchTerms
        .map((t) => `"${t.replace(/"/g, '""')}"*`)
        .join(" OR ");

      const ftsRows = db
        .prepare(`
          SELECT
            a.id AS article_id,
            f.article_slug AS article_slug,
            f.article_title AS article_title,
            f.section_id AS section_id,
            f.section_title AS section_title,
            f.body_markdown AS body_markdown,
            -bm25(kb_search_fts, 4.0, 3.0, 1.0, 1.5) AS rank_score
          FROM kb_search_fts f
          JOIN kb_articles a ON a.slug = f.article_slug
          WHERE kb_search_fts MATCH ?
          ORDER BY rank_score DESC
          LIMIT ?
        `)
        .all(ftsExpr, limit) as Array<{
        article_id: string;
        article_slug: string;
        article_title: string;
        section_id: string;
        section_title: string;
        body_markdown: string;
        rank_score: number;
      }>;

      const sectionHits: KbSearchHit[] = ftsRows.map((row) => ({
        docKind: "section",
        articleId: row.article_id,
        articleSlug: row.article_slug,
        articleTitle: row.article_title,
        sectionId: row.section_id,
        sectionTitle: row.section_title,
        snippet: buildSnippet(row.body_markdown),
        score: Number(row.rank_score ?? 1),
      }));

      // Include overview / article-title matches for full parity with DSQL search
      const seenArticleIds = new Set(
        sectionHits.map((h) => `${h.docKind}:${h.articleId}`)
      );
      const overviewCandidates = db
        .prepare(
          "SELECT id, slug, title, overview_markdown FROM kb_articles ORDER BY updated_at DESC LIMIT 50"
        )
        .all() as Array<{
        id: string;
        slug: string;
        title: string;
        overview_markdown: string;
      }>;
      const overviewHits: KbSearchHit[] = [];
      for (const art of overviewCandidates) {
        if (seenArticleIds.has(`overview:${art.id}`)) continue;
        const haystack = `${art.title} ${art.overview_markdown}`.toLowerCase();
        if (matchTerms.some((term) => haystack.includes(term.toLowerCase()))) {
          overviewHits.push({
            docKind: "overview",
            articleId: art.id,
            articleSlug: art.slug,
            articleTitle: art.title,
            sectionId: null,
            sectionTitle: null,
            snippet: buildSnippet(art.overview_markdown || art.title),
            score: 0.75,
          });
        }
      }

      return [...sectionHits, ...overviewHits].slice(0, limit);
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

      const kbArticles = (
        db
          .prepare("SELECT * FROM kb_articles ORDER BY updated_at ASC")
          .all() as Array<Parameters<typeof mapKbArticleRow>[0]>
      ).map(mapKbArticleRow);

      const kbSections = (
        db
          .prepare("SELECT * FROM kb_sections ORDER BY article_id ASC, sort_order ASC")
          .all() as Array<Parameters<typeof mapKbSectionRow>[0]>
      ).map(mapKbSectionRow);

      const kbRevisions = (
        db
          .prepare("SELECT * FROM kb_revisions ORDER BY created_at ASC")
          .all() as Array<{
          id: string;
          section_id: string;
          trigger_type: KbRevisionTrigger;
          change_summary: string;
          snapshot_title: string;
          snapshot_body_markdown: string;
          snapshot_pitfalls_markdown: string;
          created_at: string;
        }>
      ).map((r) => ({
        id: r.id,
        sectionId: r.section_id,
        triggerType: r.trigger_type,
        changeSummary: r.change_summary,
        snapshotTitle: r.snapshot_title,
        snapshotBodyMarkdown: r.snapshot_body_markdown,
        snapshotPitfallsMarkdown: r.snapshot_pitfalls_markdown,
        createdAt: r.created_at,
      }));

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
        version: 1,
        exportedAt: new Date().toISOString(),
        topics,
        subskills,
        sessions,
        messages,
        misconceptions,
        flashcards,
        cardReviews,
        kbArticles,
        kbSections,
        kbRevisions,
        appSettings,
      };
    },

    async importSnapshot(snapshot: SkillingSnapshot): Promise<void> {
      const safeSettings = stripSecretSettings(snapshot.appSettings);
      const tx = db.transaction(() => {
        db.exec(`
          DELETE FROM kb_revisions;
          DELETE FROM kb_sections;
          DELETE FROM kb_articles;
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

        const insertArticle = db.prepare(`
          INSERT INTO kb_articles (id, topic_id, slug, title, overview_markdown, updated_at)
          VALUES (?, ?, ?, ?, ?, ?)
        `);
        for (const a of snapshot.kbArticles) {
          insertArticle.run(
            a.id,
            a.topicId,
            a.slug,
            a.title,
            a.overviewMarkdown,
            a.updatedAt
          );
        }

        const insertSection = db.prepare(`
          INSERT INTO kb_sections (
            id, article_id, subskill_id, sort_order, title, body_markdown,
            pitfalls_markdown, source_session_ids_json, source_card_ids_json,
            user_edited, last_synthesized_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `);
        for (const s of snapshot.kbSections) {
          insertSection.run(
            s.id,
            s.articleId,
            s.subskillId,
            s.sortOrder,
            s.title,
            s.bodyMarkdown,
            s.pitfallsMarkdown,
            s.sourceSessionIdsJson,
            s.sourceCardIdsJson,
            s.userEdited ? 1 : 0,
            s.lastSynthesizedAt,
            s.updatedAt
          );
        }

        const insertRevision = db.prepare(`
          INSERT INTO kb_revisions (
            id, section_id, trigger_type, change_summary, snapshot_title,
            snapshot_body_markdown, snapshot_pitfalls_markdown, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        `);
        for (const r of snapshot.kbRevisions) {
          insertRevision.run(
            r.id,
            r.sectionId,
            r.triggerType,
            r.changeSummary,
            r.snapshotTitle,
            r.snapshotBodyMarkdown,
            r.snapshotPitfallsMarkdown,
            r.createdAt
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
