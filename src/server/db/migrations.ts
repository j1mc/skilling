import type Database from "better-sqlite3";

interface Migration {
  name: string;
  up(db: Database.Database): void;
}

const MIGRATIONS: Migration[] = [
  {
    name: "001_initial_schema",
    up(db: Database.Database) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS topics (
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
        );

        CREATE TABLE IF NOT EXISTS subskills (
          id TEXT PRIMARY KEY,
          topic_id TEXT NOT NULL REFERENCES topics(id) ON DELETE CASCADE,
          parent_subskill_id TEXT REFERENCES subskills(id) ON DELETE SET NULL,
          sort_order INTEGER NOT NULL DEFAULT 0,
          title TEXT NOT NULL,
          level INTEGER NOT NULL DEFAULT 0 CHECK (level >= 0 AND level <= 5),
          independent_checks INTEGER NOT NULL DEFAULT 0,
          unprompted_recall_passed INTEGER NOT NULL DEFAULT 0 CHECK (unprompted_recall_passed IN (0, 1)),
          kb_status TEXT NOT NULL DEFAULT 'locked' CHECK (
            kb_status IN ('locked', 'ready_to_migrate', 'migrated', 'update_pending')
          ),
          updated_at TEXT NOT NULL
        );

        CREATE INDEX IF NOT EXISTS idx_subskills_topic_order
          ON subskills(topic_id, sort_order);

        CREATE TABLE IF NOT EXISTS sessions (
          id TEXT PRIMARY KEY,
          topic_id TEXT NOT NULL REFERENCES topics(id) ON DELETE CASCADE,
          status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'paused', 'closed')),
          focus_subskill_id TEXT REFERENCES subskills(id) ON DELETE SET NULL,
          last_extracted_message_id TEXT,
          summary_markdown TEXT,
          started_at TEXT NOT NULL,
          closed_at TEXT
        );

        CREATE INDEX IF NOT EXISTS idx_sessions_topic_started
          ON sessions(topic_id, started_at DESC);

        CREATE TABLE IF NOT EXISTS messages (
          id TEXT PRIMARY KEY,
          session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
          seq INTEGER NOT NULL,
          role TEXT NOT NULL CHECK (role IN ('user', 'assistant', 'system')),
          content TEXT NOT NULL,
          subskill_id TEXT REFERENCES subskills(id) ON DELETE SET NULL,
          tutor_phase TEXT,
          metadata_json TEXT,
          created_at TEXT NOT NULL,
          UNIQUE(session_id, seq)
        );

        CREATE INDEX IF NOT EXISTS idx_messages_session_seq
          ON messages(session_id, seq);

        CREATE TABLE IF NOT EXISTS misconceptions (
          id TEXT PRIMARY KEY,
          topic_id TEXT NOT NULL REFERENCES topics(id) ON DELETE CASCADE,
          subskill_id TEXT NOT NULL REFERENCES subskills(id) ON DELETE CASCADE,
          session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
          description TEXT NOT NULL,
          resolved INTEGER NOT NULL DEFAULT 0 CHECK (resolved IN (0, 1)),
          created_at TEXT NOT NULL,
          resolved_at TEXT
        );

        CREATE INDEX IF NOT EXISTS idx_misconceptions_subskill
          ON misconceptions(subskill_id, resolved);

        CREATE TABLE IF NOT EXISTS flashcards (
          id TEXT PRIMARY KEY,
          topic_id TEXT NOT NULL REFERENCES topics(id) ON DELETE CASCADE,
          subskill_id TEXT NOT NULL REFERENCES subskills(id) ON DELETE CASCADE,
          source_session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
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
          stability REAL NOT NULL DEFAULT 0,
          difficulty REAL NOT NULL DEFAULT 0,
          elapsed_days INTEGER NOT NULL DEFAULT 0,
          scheduled_days INTEGER NOT NULL DEFAULT 0,
          reps INTEGER NOT NULL DEFAULT 0,
          lapses INTEGER NOT NULL DEFAULT 0,
          consecutive_correct INTEGER NOT NULL DEFAULT 0,
          last_review_at TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );

        CREATE INDEX IF NOT EXISTS idx_flashcards_due
          ON flashcards(status, due_at);

        CREATE INDEX IF NOT EXISTS idx_flashcards_subskill_status
          ON flashcards(subskill_id, status);

        CREATE TABLE IF NOT EXISTS card_reviews (
          id TEXT PRIMARY KEY,
          flashcard_id TEXT NOT NULL REFERENCES flashcards(id) ON DELETE CASCADE,
          rating INTEGER NOT NULL CHECK (rating IN (1, 2, 3, 4)),
          elapsed_ms INTEGER,
          state_before TEXT NOT NULL,
          state_after TEXT NOT NULL,
          stability_after REAL NOT NULL,
          difficulty_after REAL NOT NULL,
          reviewed_at TEXT NOT NULL
        );

        CREATE INDEX IF NOT EXISTS idx_card_reviews_card_time
          ON card_reviews(flashcard_id, reviewed_at DESC);

        CREATE TABLE IF NOT EXISTS kb_articles (
          id TEXT PRIMARY KEY,
          topic_id TEXT NOT NULL UNIQUE REFERENCES topics(id) ON DELETE CASCADE,
          slug TEXT NOT NULL UNIQUE,
          title TEXT NOT NULL,
          overview_markdown TEXT NOT NULL DEFAULT '',
          updated_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS kb_sections (
          id TEXT PRIMARY KEY,
          article_id TEXT NOT NULL REFERENCES kb_articles(id) ON DELETE CASCADE,
          subskill_id TEXT REFERENCES subskills(id) ON DELETE SET NULL,
          sort_order INTEGER NOT NULL DEFAULT 0,
          title TEXT NOT NULL,
          body_markdown TEXT NOT NULL DEFAULT '',
          pitfalls_markdown TEXT NOT NULL DEFAULT '',
          source_session_ids_json TEXT NOT NULL DEFAULT '[]',
          source_card_ids_json TEXT NOT NULL DEFAULT '[]',
          user_edited INTEGER NOT NULL DEFAULT 0 CHECK (user_edited IN (0, 1)),
          last_synthesized_at TEXT,
          updated_at TEXT NOT NULL
        );

        CREATE INDEX IF NOT EXISTS idx_kb_sections_article_order
          ON kb_sections(article_id, sort_order);

        CREATE TABLE IF NOT EXISTS kb_revisions (
          id TEXT PRIMARY KEY,
          section_id TEXT NOT NULL REFERENCES kb_sections(id) ON DELETE CASCADE,
          trigger_type TEXT NOT NULL CHECK (
            trigger_type IN ('ai_initial', 'ai_merge', 'user_edit', 'restore')
          ),
          change_summary TEXT NOT NULL DEFAULT '',
          snapshot_title TEXT NOT NULL,
          snapshot_body_markdown TEXT NOT NULL,
          snapshot_pitfalls_markdown TEXT NOT NULL,
          created_at TEXT NOT NULL
        );

        CREATE INDEX IF NOT EXISTS idx_kb_revisions_section_time
          ON kb_revisions(section_id, created_at DESC);

        CREATE VIRTUAL TABLE IF NOT EXISTS kb_search_fts USING fts5(
          section_id UNINDEXED,
          article_slug UNINDEXED,
          article_title,
          section_title,
          body_markdown,
          pitfalls_markdown
        );

        CREATE TRIGGER IF NOT EXISTS kb_sections_ai AFTER INSERT ON kb_sections BEGIN
          INSERT INTO kb_search_fts (
            section_id,
            article_slug,
            article_title,
            section_title,
            body_markdown,
            pitfalls_markdown
          )
          SELECT
            NEW.id,
            a.slug,
            a.title,
            NEW.title,
            NEW.body_markdown,
            NEW.pitfalls_markdown
          FROM kb_articles a
          WHERE a.id = NEW.article_id;
        END;

        CREATE TRIGGER IF NOT EXISTS kb_sections_au AFTER UPDATE ON kb_sections BEGIN
          DELETE FROM kb_search_fts WHERE section_id = OLD.id;
          INSERT INTO kb_search_fts (
            section_id,
            article_slug,
            article_title,
            section_title,
            body_markdown,
            pitfalls_markdown
          )
          SELECT
            NEW.id,
            a.slug,
            a.title,
            NEW.title,
            NEW.body_markdown,
            NEW.pitfalls_markdown
          FROM kb_articles a
          WHERE a.id = NEW.article_id;
        END;

        CREATE TRIGGER IF NOT EXISTS kb_sections_ad AFTER DELETE ON kb_sections BEGIN
          DELETE FROM kb_search_fts WHERE section_id = OLD.id;
        END;

        CREATE TRIGGER IF NOT EXISTS kb_articles_au AFTER UPDATE OF title, slug ON kb_articles BEGIN
          DELETE FROM kb_search_fts
          WHERE section_id IN (SELECT id FROM kb_sections WHERE article_id = NEW.id);

          INSERT INTO kb_search_fts (
            section_id,
            article_slug,
            article_title,
            section_title,
            body_markdown,
            pitfalls_markdown
          )
          SELECT
            s.id,
            NEW.slug,
            NEW.title,
            s.title,
            s.body_markdown,
            s.pitfalls_markdown
          FROM kb_sections s
          WHERE s.article_id = NEW.id;
        END;

        CREATE TABLE IF NOT EXISTS app_settings (
          key TEXT PRIMARY KEY,
          value_json TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
      `);
    },
  },
  {
    name: "002_typed_kb_schema",
    up(db: Database.Database) {
      db.exec(`
        DROP TRIGGER IF EXISTS kb_sections_ai;
        DROP TRIGGER IF EXISTS kb_sections_au;
        DROP TRIGGER IF EXISTS kb_sections_ad;
        DROP TRIGGER IF EXISTS kb_articles_au;
        DROP TABLE IF EXISTS kb_search_fts;
        DROP TABLE IF EXISTS kb_revisions;
        DROP TABLE IF EXISTS kb_sections;
        DROP TABLE IF EXISTS kb_articles;

        CREATE TABLE IF NOT EXISTS kb_entries (
          id TEXT PRIMARY KEY,
          topic_id TEXT REFERENCES topics(id) ON DELETE CASCADE,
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
          confidence REAL NOT NULL DEFAULT 0.85,
          source_session_ids_json TEXT NOT NULL DEFAULT '[]',
          source_card_ids_json TEXT NOT NULL DEFAULT '[]',
          user_edited INTEGER NOT NULL DEFAULT 0 CHECK (user_edited IN (0, 1)),
          last_synthesized_at TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );

        CREATE INDEX IF NOT EXISTS idx_kb_entries_type_updated
          ON kb_entries(entry_type, updated_at DESC);

        CREATE INDEX IF NOT EXISTS idx_kb_entries_topic_type
          ON kb_entries(topic_id, entry_type);

        CREATE TABLE IF NOT EXISTS kb_entry_subskills (
          entry_id TEXT NOT NULL REFERENCES kb_entries(id) ON DELETE CASCADE,
          subskill_id TEXT NOT NULL REFERENCES subskills(id) ON DELETE CASCADE,
          topic_id TEXT NOT NULL REFERENCES topics(id) ON DELETE CASCADE,
          sort_order INTEGER NOT NULL DEFAULT 0,
          PRIMARY KEY (entry_id, subskill_id)
        );

        CREATE INDEX IF NOT EXISTS idx_kb_entry_subskills_subskill
          ON kb_entry_subskills(subskill_id);

        CREATE INDEX IF NOT EXISTS idx_kb_entry_subskills_topic
          ON kb_entry_subskills(topic_id);

        CREATE TABLE IF NOT EXISTS kb_entry_links (
          from_entry_id TEXT NOT NULL REFERENCES kb_entries(id) ON DELETE CASCADE,
          to_entry_id TEXT NOT NULL REFERENCES kb_entries(id) ON DELETE CASCADE,
          relation TEXT NOT NULL CHECK (
            relation IN ('see_also', 'uses', 'explains', 'defines')
          ),
          PRIMARY KEY (from_entry_id, to_entry_id, relation)
        );

        CREATE INDEX IF NOT EXISTS idx_kb_entry_links_to
          ON kb_entry_links(to_entry_id);

        CREATE TABLE IF NOT EXISTS kb_entry_revisions (
          id TEXT PRIMARY KEY,
          entry_id TEXT NOT NULL REFERENCES kb_entries(id) ON DELETE CASCADE,
          trigger_type TEXT NOT NULL CHECK (
            trigger_type IN ('ai_initial', 'ai_merge', 'user_edit', 'restore')
          ),
          change_summary TEXT NOT NULL DEFAULT '',
          snapshot_title TEXT NOT NULL,
          snapshot_short_description TEXT NOT NULL DEFAULT '',
          snapshot_body_json TEXT NOT NULL,
          created_at TEXT NOT NULL
        );

        CREATE INDEX IF NOT EXISTS idx_kb_entry_revisions_entry_time
          ON kb_entry_revisions(entry_id, created_at DESC);

        CREATE TABLE IF NOT EXISTS kb_suggestions (
          id TEXT PRIMARY KEY,
          topic_id TEXT NOT NULL REFERENCES topics(id) ON DELETE CASCADE,
          subskill_id TEXT REFERENCES subskills(id) ON DELETE SET NULL,
          entry_type TEXT NOT NULL CHECK (
            entry_type IN ('task', 'concept', 'reference', 'glossary')
          ),
          subtype TEXT,
          target_entry_id TEXT REFERENCES kb_entries(id) ON DELETE SET NULL,
          proposed_title TEXT NOT NULL,
          rationale TEXT NOT NULL DEFAULT '',
          status TEXT NOT NULL DEFAULT 'pending' CHECK (
            status IN ('pending', 'generated', 'dismissed')
          ),
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );

        CREATE INDEX IF NOT EXISTS idx_kb_suggestions_topic_status
          ON kb_suggestions(topic_id, status);

        CREATE VIRTUAL TABLE IF NOT EXISTS kb_entries_fts USING fts5(
          entry_id UNINDEXED,
          entry_type UNINDEXED,
          slug UNINDEXED,
          title,
          short_description,
          search_text
        );

        CREATE TRIGGER IF NOT EXISTS kb_entries_ai AFTER INSERT ON kb_entries BEGIN
          INSERT INTO kb_entries_fts (
            entry_id, entry_type, slug, title, short_description, search_text
          ) VALUES (
            NEW.id, NEW.entry_type, NEW.slug, NEW.title, NEW.short_description, NEW.search_text
          );
        END;

        CREATE TRIGGER IF NOT EXISTS kb_entries_au AFTER UPDATE ON kb_entries BEGIN
          DELETE FROM kb_entries_fts WHERE entry_id = OLD.id;
          INSERT INTO kb_entries_fts (
            entry_id, entry_type, slug, title, short_description, search_text
          ) VALUES (
            NEW.id, NEW.entry_type, NEW.slug, NEW.title, NEW.short_description, NEW.search_text
          );
        END;

        CREATE TRIGGER IF NOT EXISTS kb_entries_ad AFTER DELETE ON kb_entries BEGIN
          DELETE FROM kb_entries_fts WHERE entry_id = OLD.id;
        END;

        UPDATE subskills
        SET kb_status = 'locked'
        WHERE kb_status IN ('migrated', 'update_pending');
      `);
    },
  },
];

export function runMigrations(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL UNIQUE,
      applied_at TEXT NOT NULL
    );
  `);

  const appliedRows = db
    .prepare("SELECT name FROM schema_migrations")
    .all() as Array<{ name: string }>;
  const applied = new Set(appliedRows.map((row) => row.name));

  const insertMigration = db.prepare(
    "INSERT INTO schema_migrations (name, applied_at) VALUES (?, ?)"
  );

  for (const migration of MIGRATIONS) {
    if (applied.has(migration.name)) {
      continue;
    }

    const applyTx = db.transaction(() => {
      migration.up(db);
      insertMigration.run(migration.name, new Date().toISOString());
    });
    applyTx();
  }
}
