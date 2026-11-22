import type { QueryResult, QueryResultRow } from "pg";

export interface DsqlMigrationClient {
  query<R extends QueryResultRow = QueryResultRow>(
    text: string,
    values?: unknown[]
  ): Promise<QueryResult<R>>;
}

export interface DsqlMigrationEntry {
  name: string;
  sql: string;
  isAsyncIndex?: boolean;
}

export interface EnsureRolesOptions {
  apiRoleArn?: string;
  backupRoleArn?: string;
}

const IAM_ROLE_ARN_REGEX =
  /^arn:aws[a-z-]*:iam::\d{12}:role\/[\w+=,.@/-]+$/;

export const DSQL_MIGRATIONS: ReadonlyArray<DsqlMigrationEntry> = [
  {
    name: "001_create_topics",
    sql: `CREATE TABLE IF NOT EXISTS topics (
      id TEXT PRIMARY KEY,
      slug TEXT NOT NULL UNIQUE,
      title TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      target_level INTEGER NOT NULL DEFAULT 4 CHECK (target_level IN (4, 5)),
      tutor_phase TEXT NOT NULL DEFAULT 'diagnostic' CHECK (
        tutor_phase IN ('intent_guard', 'diagnostic', 'teaching', 'final_assessment', 'completed')
      ),
      current_subskill_id TEXT,
      difficulty_bias INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )`,
  },
  {
    name: "002_create_subskills",
    sql: `CREATE TABLE IF NOT EXISTS subskills (
      id TEXT PRIMARY KEY,
      topic_id TEXT NOT NULL,
      parent_subskill_id TEXT,
      sort_order INTEGER NOT NULL DEFAULT 0,
      title TEXT NOT NULL,
      level INTEGER NOT NULL DEFAULT 0 CHECK (level >= 0 AND level <= 5),
      independent_checks INTEGER NOT NULL DEFAULT 0,
      unprompted_recall_passed INTEGER NOT NULL DEFAULT 0 CHECK (unprompted_recall_passed IN (0, 1)),
      kb_status TEXT NOT NULL DEFAULT 'locked' CHECK (
        kb_status IN ('locked', 'ready_to_migrate', 'migrated', 'update_pending')
      ),
      updated_at TEXT NOT NULL
    )`,
  },
  {
    name: "003_idx_subskills_topic_order",
    isAsyncIndex: true,
    sql: `CREATE INDEX ASYNC IF NOT EXISTS idx_subskills_topic_order
      ON subskills (topic_id, sort_order) INCLUDE (level, kb_status)`,
  },
  {
    name: "004_create_sessions",
    sql: `CREATE TABLE IF NOT EXISTS sessions (
      id TEXT PRIMARY KEY,
      topic_id TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'paused', 'closed')),
      focus_subskill_id TEXT,
      last_extracted_message_id TEXT,
      summary_markdown TEXT,
      started_at TEXT NOT NULL,
      closed_at TEXT
    )`,
  },
  {
    name: "005_idx_sessions_topic_started",
    isAsyncIndex: true,
    sql: `CREATE INDEX ASYNC IF NOT EXISTS idx_sessions_topic_started
      ON sessions (topic_id, started_at)`,
  },
  {
    name: "006_create_messages",
    sql: `CREATE TABLE IF NOT EXISTS messages (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      seq INTEGER NOT NULL,
      role TEXT NOT NULL CHECK (role IN ('user', 'assistant', 'system')),
      content TEXT NOT NULL,
      subskill_id TEXT,
      tutor_phase TEXT,
      metadata_json TEXT,
      created_at TEXT NOT NULL,
      UNIQUE (session_id, seq)
    )`,
  },
  {
    name: "007_idx_messages_session_seq",
    isAsyncIndex: true,
    sql: `CREATE INDEX ASYNC IF NOT EXISTS idx_messages_session_seq
      ON messages (session_id, seq)`,
  },
  {
    name: "008_create_misconceptions",
    sql: `CREATE TABLE IF NOT EXISTS misconceptions (
      id TEXT PRIMARY KEY,
      topic_id TEXT NOT NULL,
      subskill_id TEXT NOT NULL,
      session_id TEXT NOT NULL,
      description TEXT NOT NULL,
      resolved INTEGER NOT NULL DEFAULT 0 CHECK (resolved IN (0, 1)),
      created_at TEXT NOT NULL,
      resolved_at TEXT
    )`,
  },
  {
    name: "009_idx_misconceptions_subskill",
    isAsyncIndex: true,
    sql: `CREATE INDEX ASYNC IF NOT EXISTS idx_misconceptions_subskill
      ON misconceptions (subskill_id, resolved)`,
  },
  {
    name: "010_idx_misconceptions_topic",
    isAsyncIndex: true,
    sql: `CREATE INDEX ASYNC IF NOT EXISTS idx_misconceptions_topic
      ON misconceptions (topic_id)`,
  },
  {
    name: "011_idx_misconceptions_session",
    isAsyncIndex: true,
    sql: `CREATE INDEX ASYNC IF NOT EXISTS idx_misconceptions_session
      ON misconceptions (session_id)`,
  },
  {
    name: "012_create_flashcards",
    sql: `CREATE TABLE IF NOT EXISTS flashcards (
      id TEXT PRIMARY KEY,
      topic_id TEXT NOT NULL,
      subskill_id TEXT NOT NULL,
      source_session_id TEXT NOT NULL,
      card_type TEXT NOT NULL CHECK (
        card_type IN ('concept', 'why_reasoning', 'prediction', 'misconception_trap', 'practical')
      ),
      front TEXT NOT NULL,
      back TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'draft' CHECK (
        status IN ('draft', 'active', 'suspended', 'archived')
      ),
      fsrs_state TEXT NOT NULL DEFAULT 'new' CHECK (
        fsrs_state IN ('new', 'learning', 'review', 'relearning')
      ),
      due_at TEXT NOT NULL,
      stability DOUBLE PRECISION NOT NULL DEFAULT 0,
      difficulty DOUBLE PRECISION NOT NULL DEFAULT 0,
      elapsed_days INTEGER NOT NULL DEFAULT 0,
      scheduled_days INTEGER NOT NULL DEFAULT 0,
      reps INTEGER NOT NULL DEFAULT 0,
      lapses INTEGER NOT NULL DEFAULT 0,
      consecutive_correct INTEGER NOT NULL DEFAULT 0,
      last_review_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )`,
  },
  {
    name: "013_idx_flashcards_due",
    isAsyncIndex: true,
    sql: `CREATE INDEX ASYNC IF NOT EXISTS idx_flashcards_due
      ON flashcards (status, due_at)`,
  },
  {
    name: "014_idx_flashcards_subskill_status",
    isAsyncIndex: true,
    sql: `CREATE INDEX ASYNC IF NOT EXISTS idx_flashcards_subskill_status
      ON flashcards (subskill_id, status) INCLUDE (fsrs_state, stability, consecutive_correct)`,
  },
  {
    name: "015_idx_flashcards_topic_status_due",
    isAsyncIndex: true,
    sql: `CREATE INDEX ASYNC IF NOT EXISTS idx_flashcards_topic_status_due
      ON flashcards (topic_id, status, due_at)`,
  },
  {
    name: "016_idx_flashcards_source_session",
    isAsyncIndex: true,
    sql: `CREATE INDEX ASYNC IF NOT EXISTS idx_flashcards_source_session
      ON flashcards (source_session_id)`,
  },
  {
    name: "017_create_card_reviews",
    sql: `CREATE TABLE IF NOT EXISTS card_reviews (
      id TEXT PRIMARY KEY,
      flashcard_id TEXT NOT NULL,
      rating INTEGER NOT NULL CHECK (rating IN (1, 2, 3, 4)),
      elapsed_ms INTEGER,
      state_before TEXT NOT NULL,
      state_after TEXT NOT NULL,
      stability_after DOUBLE PRECISION NOT NULL,
      difficulty_after DOUBLE PRECISION NOT NULL,
      reviewed_at TEXT NOT NULL
    )`,
  },
  {
    name: "018_idx_card_reviews_card_time",
    isAsyncIndex: true,
    sql: `CREATE INDEX ASYNC IF NOT EXISTS idx_card_reviews_card_time
      ON card_reviews (flashcard_id, reviewed_at)`,
  },
  {
    name: "019_create_kb_articles",
    sql: `CREATE TABLE IF NOT EXISTS kb_articles (
      id TEXT PRIMARY KEY,
      topic_id TEXT NOT NULL UNIQUE,
      slug TEXT NOT NULL UNIQUE,
      title TEXT NOT NULL,
      overview_markdown TEXT NOT NULL DEFAULT '',
      updated_at TEXT NOT NULL
    )`,
  },
  {
    name: "020_create_kb_sections",
    sql: `CREATE TABLE IF NOT EXISTS kb_sections (
      id TEXT PRIMARY KEY,
      article_id TEXT NOT NULL,
      subskill_id TEXT,
      sort_order INTEGER NOT NULL DEFAULT 0,
      title TEXT NOT NULL,
      body_markdown TEXT NOT NULL DEFAULT '',
      pitfalls_markdown TEXT NOT NULL DEFAULT '',
      source_session_ids_json TEXT NOT NULL DEFAULT '[]',
      source_card_ids_json TEXT NOT NULL DEFAULT '[]',
      user_edited INTEGER NOT NULL DEFAULT 0 CHECK (user_edited IN (0, 1)),
      last_synthesized_at TEXT,
      updated_at TEXT NOT NULL
    )`,
  },
  {
    name: "021_idx_kb_sections_article_order",
    isAsyncIndex: true,
    sql: `CREATE INDEX ASYNC IF NOT EXISTS idx_kb_sections_article_order
      ON kb_sections (article_id, sort_order)`,
  },
  {
    name: "022_idx_kb_sections_subskill",
    isAsyncIndex: true,
    sql: `CREATE INDEX ASYNC IF NOT EXISTS idx_kb_sections_subskill
      ON kb_sections (subskill_id)`,
  },
  {
    name: "023_create_kb_revisions",
    sql: `CREATE TABLE IF NOT EXISTS kb_revisions (
      id TEXT PRIMARY KEY,
      section_id TEXT NOT NULL,
      trigger_type TEXT NOT NULL CHECK (
        trigger_type IN ('ai_initial', 'ai_merge', 'user_edit', 'restore')
      ),
      change_summary TEXT NOT NULL DEFAULT '',
      snapshot_title TEXT NOT NULL,
      snapshot_body_markdown TEXT NOT NULL,
      snapshot_pitfalls_markdown TEXT NOT NULL,
      created_at TEXT NOT NULL
    )`,
  },
  {
    name: "024_idx_kb_revisions_section_time",
    isAsyncIndex: true,
    sql: `CREATE INDEX ASYNC IF NOT EXISTS idx_kb_revisions_section_time
      ON kb_revisions (section_id, created_at)`,
  },
  {
    name: "025_create_kb_search_tokens",
    sql: `CREATE TABLE IF NOT EXISTS kb_search_tokens (
      token TEXT NOT NULL,
      doc_id TEXT NOT NULL,
      doc_kind TEXT NOT NULL CHECK (doc_kind IN ('section', 'overview')),
      article_id TEXT NOT NULL,
      section_id TEXT,
      score DOUBLE PRECISION NOT NULL,
      PRIMARY KEY (token, doc_id)
    )`,
  },
  {
    name: "026_idx_kb_search_tokens_article",
    isAsyncIndex: true,
    sql: `CREATE INDEX ASYNC IF NOT EXISTS idx_kb_search_tokens_article
      ON kb_search_tokens (article_id)`,
  },
  {
    name: "027_idx_kb_search_tokens_doc",
    isAsyncIndex: true,
    sql: `CREATE INDEX ASYNC IF NOT EXISTS idx_kb_search_tokens_doc
      ON kb_search_tokens (doc_id)`,
  },
  {
    name: "028_create_app_settings",
    sql: `CREATE TABLE IF NOT EXISTS app_settings (
      key TEXT PRIMARY KEY CHECK (key NOT LIKE 'api_key_%'),
      value_json TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )`,
  },
  {
    name: "029_drop_kb_search_tokens",
    sql: "DROP TABLE IF EXISTS kb_search_tokens",
  },
  {
    name: "030_drop_kb_revisions",
    sql: "DROP TABLE IF EXISTS kb_revisions",
  },
  {
    name: "031_drop_kb_sections",
    sql: "DROP TABLE IF EXISTS kb_sections",
  },
  {
    name: "032_drop_kb_articles",
    sql: "DROP TABLE IF EXISTS kb_articles",
  },
  {
    name: "033_create_kb_entries",
    sql: `CREATE TABLE IF NOT EXISTS kb_entries (
      id TEXT PRIMARY KEY,
      topic_id TEXT,
      entry_type TEXT NOT NULL CHECK (
        entry_type IN ('task', 'concept', 'reference', 'glossary')
      ),
      subtype TEXT,
      slug TEXT NOT NULL UNIQUE,
      title TEXT NOT NULL,
      short_description TEXT NOT NULL DEFAULT '',
      applies_to_json TEXT NOT NULL DEFAULT '[]',
      body_json TEXT NOT NULL,
      search_text TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'published' CHECK (
        status IN ('draft', 'published')
      ),
      confidence DOUBLE PRECISION NOT NULL DEFAULT 0.85,
      source_session_ids_json TEXT NOT NULL DEFAULT '[]',
      source_card_ids_json TEXT NOT NULL DEFAULT '[]',
      user_edited INTEGER NOT NULL DEFAULT 0 CHECK (user_edited IN (0, 1)),
      last_synthesized_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )`,
  },
  {
    name: "034_idx_kb_entries_type_updated",
    isAsyncIndex: true,
    sql: `CREATE INDEX ASYNC IF NOT EXISTS idx_kb_entries_type_updated
      ON kb_entries (entry_type, updated_at)`,
  },
  {
    name: "035_idx_kb_entries_topic_type",
    isAsyncIndex: true,
    sql: `CREATE INDEX ASYNC IF NOT EXISTS idx_kb_entries_topic_type
      ON kb_entries (topic_id, entry_type)`,
  },
  {
    name: "036_create_kb_entry_subskills",
    sql: `CREATE TABLE IF NOT EXISTS kb_entry_subskills (
      entry_id TEXT NOT NULL,
      subskill_id TEXT NOT NULL,
      topic_id TEXT NOT NULL,
      sort_order INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (entry_id, subskill_id)
    )`,
  },
  {
    name: "037_idx_kb_entry_subskills_subskill",
    isAsyncIndex: true,
    sql: `CREATE INDEX ASYNC IF NOT EXISTS idx_kb_entry_subskills_subskill
      ON kb_entry_subskills (subskill_id)`,
  },
  {
    name: "038_idx_kb_entry_subskills_topic",
    isAsyncIndex: true,
    sql: `CREATE INDEX ASYNC IF NOT EXISTS idx_kb_entry_subskills_topic
      ON kb_entry_subskills (topic_id)`,
  },
  {
    name: "039_create_kb_entry_links",
    sql: `CREATE TABLE IF NOT EXISTS kb_entry_links (
      from_entry_id TEXT NOT NULL,
      to_entry_id TEXT NOT NULL,
      relation TEXT NOT NULL CHECK (
        relation IN ('see_also', 'uses', 'explains', 'defines')
      ),
      PRIMARY KEY (from_entry_id, to_entry_id, relation)
    )`,
  },
  {
    name: "040_idx_kb_entry_links_to",
    isAsyncIndex: true,
    sql: `CREATE INDEX ASYNC IF NOT EXISTS idx_kb_entry_links_to
      ON kb_entry_links (to_entry_id)`,
  },
  {
    name: "041_create_kb_entry_revisions",
    sql: `CREATE TABLE IF NOT EXISTS kb_entry_revisions (
      id TEXT PRIMARY KEY,
      entry_id TEXT NOT NULL,
      trigger_type TEXT NOT NULL CHECK (
        trigger_type IN ('ai_initial', 'ai_merge', 'user_edit', 'restore')
      ),
      change_summary TEXT NOT NULL DEFAULT '',
      snapshot_title TEXT NOT NULL,
      snapshot_short_description TEXT NOT NULL DEFAULT '',
      snapshot_body_json TEXT NOT NULL,
      created_at TEXT NOT NULL
    )`,
  },
  {
    name: "042_idx_kb_entry_revisions_entry_time",
    isAsyncIndex: true,
    sql: `CREATE INDEX ASYNC IF NOT EXISTS idx_kb_entry_revisions_entry_time
      ON kb_entry_revisions (entry_id, created_at)`,
  },
  {
    name: "043_create_kb_suggestions",
    sql: `CREATE TABLE IF NOT EXISTS kb_suggestions (
      id TEXT PRIMARY KEY,
      topic_id TEXT NOT NULL,
      subskill_id TEXT,
      entry_type TEXT NOT NULL CHECK (
        entry_type IN ('task', 'concept', 'reference', 'glossary')
      ),
      subtype TEXT,
      target_entry_id TEXT,
      proposed_title TEXT NOT NULL,
      rationale TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'pending' CHECK (
        status IN ('pending', 'generated', 'dismissed')
      ),
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )`,
  },
  {
    name: "044_idx_kb_suggestions_topic_status",
    isAsyncIndex: true,
    sql: `CREATE INDEX ASYNC IF NOT EXISTS idx_kb_suggestions_topic_status
      ON kb_suggestions (topic_id, status)`,
  },
  {
    name: "045_create_kb_search_tokens_v2",
    sql: `CREATE TABLE IF NOT EXISTS kb_search_tokens (
      token TEXT NOT NULL,
      entry_id TEXT NOT NULL,
      entry_type TEXT NOT NULL CHECK (
        entry_type IN ('task', 'concept', 'reference', 'glossary')
      ),
      score DOUBLE PRECISION NOT NULL,
      PRIMARY KEY (token, entry_id)
    )`,
  },
  {
    name: "046_idx_kb_search_tokens_entry",
    isAsyncIndex: true,
    sql: `CREATE INDEX ASYNC IF NOT EXISTS idx_kb_search_tokens_entry
      ON kb_search_tokens (entry_id)`,
  },
  {
    name: "047_reset_subskill_kb_status",
    sql: `UPDATE subskills
      SET kb_status = 'locked'
      WHERE kb_status IN ('migrated', 'update_pending')`,
  },
];

async function waitForAsyncIndexJob(
  client: DsqlMigrationClient,
  jobId: string,
  pollIntervalMs = 250,
  maxPolls = 240
): Promise<void> {
  try {
    await client.query("CALL sys.wait_for_job($1)", [jobId]);
    return;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const code = (err as { code?: string }).code;
    if (code !== "42883" && !/wait_for_job/i.test(message)) {
      throw err;
    }
  }

  for (let i = 0; i < maxPolls; i += 1) {
    const statusRes = await client.query<{ status: string }>(
      "SELECT status FROM sys.jobs WHERE job_id = $1",
      [jobId]
    );
    const status = statusRes.rows[0]?.status?.toLowerCase() ?? "completed";
    if (status === "completed" || status === "succeeded") {
      return;
    }
    if (status === "failed" || status === "canceled" || status === "cancelled") {
      throw new Error(`DSQL async index job ${jobId} ${status}`);
    }
    await new Promise((resolve) => setTimeout(resolve, pollIntervalMs));
  }

  throw new Error(`Timed out waiting for DSQL async index job ${jobId}`);
}

export async function runDsqlMigrations(
  client: DsqlMigrationClient,
  options: { pollIntervalMs?: number } = {}
): Promise<string[]> {
  await client.query(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      name TEXT PRIMARY KEY,
      applied_at TEXT NOT NULL
    )
  `);

  const appliedRes = await client.query<{ name: string }>(
    "SELECT name FROM schema_migrations"
  );
  const applied = new Set(appliedRes.rows.map((row) => row.name));
  const newlyApplied: string[] = [];

  for (const migration of DSQL_MIGRATIONS) {
    if (applied.has(migration.name)) {
      continue;
    }

    const result = await client.query<{ job_id?: string }>(migration.sql);
    const jobId = result.rows?.[0]?.job_id;
    if (migration.isAsyncIndex) {
      if (jobId) {
        await waitForAsyncIndexJob(client, jobId, options.pollIntervalMs ?? 250);
      }

      const invalidRes = await client.query<{ index_name: string }>(
        `SELECT c.relname AS index_name
         FROM pg_index i
         JOIN pg_class c ON c.oid = i.indexrelid
         JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = 'public' AND i.indisvalid = false`
      );
      if (invalidRes.rows.length > 0) {
        const names = invalidRes.rows.map((r) => r.index_name).join(", ");
        throw new Error(
          `Invalid DSQL index detected after migration ${migration.name}: ${names}`
        );
      }
    }

    await client.query(
      "INSERT INTO schema_migrations (name, applied_at) VALUES ($1, $2) ON CONFLICT (name) DO NOTHING",
      [migration.name, new Date().toISOString()]
    );
    newlyApplied.push(migration.name);
  }

  return newlyApplied;
}

function validateIamRoleArn(arn: string): string {
  const trimmed = arn.trim();
  if (!IAM_ROLE_ARN_REGEX.test(trimmed)) {
    throw new Error(`Invalid IAM Role ARN: ${arn}`);
  }
  return trimmed;
}

async function ensureRoleExists(
  client: DsqlMigrationClient,
  roleName: "skilling_app" | "skilling_backup",
  existingRoles: Set<string>
): Promise<void> {
  if (existingRoles.has(roleName)) {
    return;
  }
  try {
    await client.query(`CREATE ROLE ${roleName} WITH LOGIN`);
  } catch (err) {
    if ((err as { code?: string }).code !== "42710") {
      throw err;
    }
  }
}

export async function ensureAppRuntimeRoles(
  client: DsqlMigrationClient,
  options: EnsureRolesOptions = {}
): Promise<void> {
  const rolesRes = await client.query<{ rolname: string }>(
    "SELECT rolname FROM pg_roles WHERE rolname = ANY($1)",
    [["skilling_app", "skilling_backup"]]
  );
  const existingRoles = new Set(rolesRes.rows.map((r) => r.rolname));

  await ensureRoleExists(client, "skilling_app", existingRoles);
  await ensureRoleExists(client, "skilling_backup", existingRoles);

  const APP_RW_TABLES = [
    "topics",
    "subskills",
    "sessions",
    "messages",
    "misconceptions",
    "flashcards",
    "card_reviews",
    "kb_entries",
    "kb_entry_subskills",
    "kb_entry_links",
    "kb_entry_revisions",
    "kb_suggestions",
    "kb_search_tokens",
    "app_settings",
  ].join(", ");
  const BACKUP_READ_TABLES = `${APP_RW_TABLES}, schema_migrations`;

  await client.query(
    `GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE ${APP_RW_TABLES} TO skilling_app`
  );
  await client.query(
    `GRANT SELECT ON TABLE ${BACKUP_READ_TABLES} TO skilling_backup`
  );

  const mappingsToEnsure: Array<{
    pgRole: "skilling_app" | "skilling_backup";
    arn: string;
  }> = [];
  if (options.apiRoleArn) {
    mappingsToEnsure.push({
      pgRole: "skilling_app",
      arn: validateIamRoleArn(options.apiRoleArn),
    });
  }
  if (options.backupRoleArn) {
    mappingsToEnsure.push({
      pgRole: "skilling_backup",
      arn: validateIamRoleArn(options.backupRoleArn),
    });
  }

  if (mappingsToEnsure.length === 0) {
    return;
  }

  const mappingsRes = await client.query<{ pg_role_name: string; arn: string }>(
    "SELECT pg_role_name, arn FROM sys.iam_pg_role_mappings"
  );
  const existingMappings = new Set(
    mappingsRes.rows.map((row) => `${row.pg_role_name}::${row.arn}`)
  );

  for (const mapping of mappingsToEnsure) {
    const key = `${mapping.pgRole}::${mapping.arn}`;
    if (existingMappings.has(key)) {
      continue;
    }
    try {
      await client.query(
        `AWS IAM GRANT ${mapping.pgRole} TO '${mapping.arn}'`
      );
    } catch (err) {
      if ((err as { code?: string }).code !== "42710") {
        throw err;
      }
    }
  }
}
