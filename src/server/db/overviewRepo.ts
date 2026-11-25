import { randomUUID } from "node:crypto";
import type Database from "better-sqlite3";
import type {
  CreateTopicInput,
  TopicSummary,
  TutorPhase,
  WorkspaceOverview,
} from "../../shared/contracts.js";
import {
  isProviderConfigured,
  resolveRuntimeLLMConfig,
  resolveRuntimeLLMConfigAsync,
} from "../settings/settingsRepo.js";
import type { DataStore } from "./types.js";

function slugifyTitle(title: string): string {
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
    subskillCount: row.subskill_count,
    masteredSubskillCount: row.mastered_subskill_count,
    migratedSubskillCount: row.migrated_subskill_count,
    dueCardCount: row.due_card_count,
    ownedKbEntryCount: row.owned_kb_entry_count,
    updatedAt: row.updated_at,
  };
}

export function listTopics(db: Database.Database, limit = 50): TopicSummary[] {
  const nowIso = new Date().toISOString();
  const rows = db
    .prepare(
      `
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
      ORDER BY t.updated_at DESC
      LIMIT ?
    `
    )
    .all(nowIso, limit) as RawTopicSummaryRow[];

  return rows.map(mapTopicSummary);
}

export function createTopic(
  db: Database.Database,
  input: CreateTopicInput
): TopicSummary {
  const id = randomUUID();
  const slug = generateUniqueSlug(db, input.title);
  const now = new Date().toISOString();
  const targetLevel = input.targetLevel ?? 4;
  const description = input.description ?? "";

  db.prepare(
    `
    INSERT INTO topics (
      id, slug, title, description, target_level, tutor_phase, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, 'diagnostic', ?, ?)
  `
  ).run(id, slug, input.title, description, targetLevel, now, now);

  return {
    id,
    slug,
    title: input.title,
    description,
    targetLevel,
    tutorPhase: "diagnostic",
    subskillCount: 0,
    masteredSubskillCount: 0,
    migratedSubskillCount: 0,
    dueCardCount: 0,
    ownedKbEntryCount: 0,
    updatedAt: now,
  };
}

export function getWorkspaceOverview(
  db: Database.Database,
  env: NodeJS.ProcessEnv = process.env
): WorkspaceOverview {
  const nowIso = new Date().toISOString();

  const topicCounts = db
    .prepare(
      `
      SELECT
        COUNT(*) AS total,
        SUM(CASE WHEN tutor_phase != 'completed' THEN 1 ELSE 0 END) AS active,
        SUM(CASE WHEN tutor_phase = 'completed' THEN 1 ELSE 0 END) AS mastered
      FROM topics
    `
    )
    .get() as { total: number; active: number | null; mastered: number | null };

  const dueRow = db
    .prepare(
      `
      SELECT COUNT(*) AS count
      FROM flashcards
      WHERE status = 'active' AND due_at <= ?
    `
    )
    .get(nowIso) as { count: number };

  const cohortRow = db
    .prepare(
      `
      SELECT COUNT(*) AS count
      FROM subskills
      WHERE kb_status IN ('ready_to_migrate', 'update_pending')
    `
    )
    .get() as { count: number };

  const kbRow = db
    .prepare("SELECT COUNT(*) AS count FROM kb_entries")
    .get() as { count: number };

  const suggestionRow = db
    .prepare("SELECT COUNT(*) AS count FROM kb_suggestions WHERE status = 'pending'")
    .get() as { count: number };

  const recentTopics = listTopics(db, 10);
  const llmConfig = resolveRuntimeLLMConfig(db, env);

  return {
    topicsCount: topicCounts.total ?? 0,
    activeTopicsCount: topicCounts.active ?? 0,
    masteredTopicsCount: topicCounts.mastered ?? 0,
    dueCardsCount: dueRow.count ?? 0,
    readyCohortsCount: cohortRow.count ?? 0,
    kbEntriesCount: kbRow.count ?? 0,
    pendingKbSuggestionsCount: suggestionRow.count ?? 0,
    recentTopics,
    llmConfigured: isProviderConfigured(llmConfig),
    activeProvider: llmConfig.provider,
    activeModel: llmConfig.model,
  };
}

export async function getWorkspaceOverviewAsync(
  store: DataStore,
  env: NodeJS.ProcessEnv = process.env
): Promise<WorkspaceOverview> {
  const nowIso = new Date().toISOString();
  const [counts, recentTopics, llmConfig] = await Promise.all([
    store.getWorkspaceOverviewCounts(nowIso),
    store.listTopics(10),
    resolveRuntimeLLMConfigAsync(store, env),
  ]);

  return {
    topicsCount: counts.topicsCount,
    activeTopicsCount: counts.activeTopicsCount,
    masteredTopicsCount: counts.masteredTopicsCount,
    dueCardsCount: counts.dueCardsCount,
    readyCohortsCount: counts.readyCohortsCount,
    kbEntriesCount: counts.kbEntriesCount,
    pendingKbSuggestionsCount: counts.pendingKbSuggestionsCount,
    recentTopics,
    llmConfigured: isProviderConfigured(llmConfig),
    activeProvider: llmConfig.provider,
    activeModel: llmConfig.model,
  };
}
