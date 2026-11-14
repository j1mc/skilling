# Skilling — Application Specification

**Status:** Draft for Review  
**Design System:** Astryx v0.7.15 (`@astryxdesign/core`, `@astryxdesign/theme-neutral`)  
**Core Skill:** [`socratic-tutor`](.agents/skills/socratic-tutor/SKILL.md)

---

## 1. Product Overview & Core Learning Loop

**Skilling** is a local-first, single-user full-stack web application that closes the loop between **active discovery**, **long-term retention**, and **curated personal documentation**:

1. **Part 1 — Acquire (Socratic Studio):** An AI tutor guides the learner from their current understanding to mastery using the maieutic (Socratic) method defined in `.agents/skills/socratic-tutor/SKILL.md`, across resumable study sessions backed by a live `0–5` subskill map.
2. **Part 2 — Retain (Spaced-Repetition Flashcards):** Closing any Socratic session analyzes the newly covered transcript turns, subskill level transitions, and logged misconceptions to generate subskill-linked flashcards scheduled with **FSRS v4.5** (`ts-fsrs`).
3. **Part 3 — Synthesize (Living Topic Knowledgebase):** Subskills act as **graduation cohorts**. Once every active flashcard in a subskill cohort satisfies the spaced-repetition retention threshold, an AI synthesis pipeline merges the mastered concepts, concrete examples, and resolved misconceptions into a living, editable, Markdown-exportable Topic Knowledgebase.

```mermaid
flowchart LR
  T["Topic & Resumable Socratic Session (Part 1)"] -->|"End Session & Extract"| C["Transcript Extraction & Card Curation (Part 2)"]
  C -->|"Commit Active Deck"| R["FSRS v4.5 Spaced Review"]
  R -->|"100% of Subskill Cards >= Retention Threshold"| G["Subskill Cohort Graduation"]
  G -->|"AI Synthesis & Safe Merge"| KB["Living Topic Knowledgebase (Part 3)"]
  KB -.->|"Re-drill Subskill in Socratic Studio"| T
```

### Architecture Summary

| Layer | Technology & Responsibility |
| :--- | :--- |
| **Frontend** | Vite + React 19 + TypeScript + Astryx v0.7.15 + StyleX (`@stylexjs/rollup-plugin`) |
| **Backend** | Node.js + TypeScript HTTP/SSE server (`tsx` / native Node ESM) |
| **Storage** | Local SQLite database (with `FTS5` full-text search) stored in `data/skilling.db` |
| **LLM Integration** | Multi-provider adapter supporting Google Gemini, Anthropic Claude, and OpenAI / Ollama. It should also include the ability to use local models via generic OpenAI endpoints. |
| **Spaced Repetition** | FSRS v4.5 scheduler (`ts-fsrs`) running deterministically on the backend |

---

## 2. Part 1 Specification — AI Socratic Learning Tool

Part 1 implements the `.agents/skills/socratic-tutor/SKILL.md` workflow as an interactive, stateful tutoring studio rather than a stateless chat box.

### 2.1 Intent Guard
- Distinguishes quick one-off questions (`"what is X"`, `"explain X"`, `"how do I use X"`) from explicit tutoring requests (`"teach me"`, `"tutor me"`, `"quiz me"`, `"drill me"`, `"help me master"`), or explicit course creation via the **New Socratic Topic** UI.
- If a user starts from an open prompt and intent is ambiguous, the tutor asks one short confirmation question (*"Want a quick answer, or should I actually teach you this properly?"*) before launching a diagnostic.

### 2.2 Topic Decomposition & Diagnostic Placement
1. **Decomposition:** The tutor decomposes the topic into **4–10 concrete subskills** (fewer for narrow topics; for broad topics, a 2-level subskill tree where the first branch is selected for active study).
2. **Diagnostic Announcement:** The tutor explicitly tells the user it will ask a few questions, one at a time, to gauge existing knowledge.
3. **Diagnostic Probing:** Asks **3–5 probing questions** spanning easy to hard—strictly one question per turn—to assign initial subskill levels (`0–5`). **Zero teaching occurs during the diagnostic phase.**
4. **Skill Map & Starting Proposal:** Displays the initial Skill Map and proposes the starting subskill. The learner can accept or override via chat or by clicking a subskill row in the Skill Map side panel.

### 2.3 Skill Map & Proficiency Scale (`0–5`)

| Level | Label | Meaning |
| :---: | :--- | :--- |
| `0` | Unaware | No prior exposure |
| `1` | Heard of it | Recognizes terminology only |
| `2` | Can follow along | Understands guided walkthroughs |
| `3` | Can do with help | Solves with hints or scaffolding |
| `4` | Can do independently | **Default mastery target** |
| `5` | Can teach it / handle edge cases | **Full-mastery target**; handles adversarial & edge cases |

- Every topic tracks `target_level` (`4` by default, or `5` when the learner chooses full mastery).
- Whenever a subskill level changes or the learner requests progress, the tutor updates the persisted Skill Map and renders/refreshes the visual map (and supports the canonical ASCII bar representation using `█` / `░` when requested in chat).

### 2.4 Strict Maieutic Teaching Loop
- **One-Question Rule:** Assistant turns in `diagnostic`, `teaching`, and `final_assessment` phases must ask **strictly one** question and stop immediately—no trailing hints, sample answers, or post-question lectures. Enforced through system prompt instructions and server-side turn validation/post-processing.
- **Question Types:** Prioritize questions that require the learner to:
  - Predict an outcome (e.g., code output, state transition, query result),
  - Explain *why* a mechanism works,
  - Spot the flaw in a plausible-but-wrong claim,
  - Apply an idea to a novel case,
  - Connect two subskills,
  - Complete practical micro-exercises evaluated on actual output/logic rather than hand-waving.
- **Handling Wrong Answers:** Never immediately give away the answer. Ask a narrower follow-up question that exposes the contradiction in the learner's reasoning. Provide a concise direct explanation only after **2–3 failed attempts** on the same point, then immediately re-test the concept from a different angle.
- **Handling Correct Answers:** Avoid empty flattery (*"Great try!"* / *"Awesome!"*). Acknowledge concisely and occasionally play **devil's advocate** (*"Are you sure? What happens when X is true?"*) so the learner must defend sound reasoning under pressure.
- **Targeted New Material:** Limit direct explanations to a few crisp sentences only when introducing genuinely new material the learner cannot derive, then immediately return to questioning.

### 2.5 Strict Evaluation & Interleaved In-Session Review
- **Earned Promotions:** Raise a subskill's level only after **`>= 2` independent checks** on that subskill, with **at least `1` unprompted recall check** (not immediately following an explanation).
- **Probe Vague Answers:** Partial or vague answers do not count as passes; the tutor probes until understanding is unambiguous and never credits insights the user did not state.
- **Interleaved Spaced Review:** Periodically inject unannounced review questions covering earlier subskills. If the learner fails an interleaved check, **demote** the subskill level and revisit it.
- **Level 5 Bar:** Requires both passing an adversarial/edge-case question and explaining the concept clearly enough to teach someone else.

### 2.6 Course Mastery & Final Assessment
- When every active subskill reaches `target_level` (`4/5` or `5/5`), the tutor transitions to `final_assessment`: a mixed assessment containing at least one question per subskill plus at least one integrative cross-subskill problem.
- **Pass:** Marks the topic `mastered`, displays the final Skill Map, and summarizes remaining weak spots/edge cases.
- **Fail:** Returns affected subskills to the teaching loop for remediation.

### 2.7 User Commands (Chat & Studio Toolbar)

| Command | Behavior |
| :--- | :--- |
| `show progress` | Renders current Skill Map (`0–5` levels and overall mastery %) |
| `harder` / `easier` | Adjusts tutor difficulty bias (`difficulty_bias` persisted on session/topic) |
| `just tell me` | One-turn override suspending Socratic questioning to answer directly, then resumes Socratic mode |
| `save state` | Emits a compact portable state block (topic, subskill levels, misconceptions, coverage summary) |
| `resume from: <block>` | Parses a pasted state block, restores/creates topic state, and resumes tutoring |

### 2.8 Resumable Multi-Session Topics
- Learners can click **End Session & Generate Cards** at any time without closing or resetting the parent Topic.
- SQLite persists the Topic's subskill tree, levels, independent check counters, active/resolved misconceptions, `current_subskill_id`, and `tutor_phase`.
- Starting a new session on an existing Topic resumes seamlessly from the saved state, injecting a compact context summary (prior levels, open misconceptions, recent turns) into the tutor's system context.
- **Empty/Early-Exit Guard:** If a session is closed before any post-diagnostic teaching turns occurred (or zero concepts were exercised), the session closes cleanly (`status = 'paused'`) and skips flashcard generation rather than inventing filler cards.

### 2.9 Structured Tutor State Synchronization
During each streamed Socratic turn, the backend utilizes LLM tool calls / structured metadata events alongside prose tokens so SQLite and the UI Skill Map remain strictly synchronized:
- `set_skill_map` — Initializes or updates the `4–10` subskills (and optional 2-level hierarchy).
- `record_subskill_check` — Logs pass/fail, check type (`unprompted_recall` | `guided` | `adversarial` | `interleaved`), and level delta.
- `log_misconception` — Records or marks resolved a specific learner misconception tied to a subskill.
- `set_tutor_phase` — Transitions between `intent_guard`, `diagnostic`, `teaching`, `final_assessment`, and `completed`.

---

## 3. Part 2 Specification — Post-Session Review & Spaced-Repetition Flashcards

### 3.1 Incremental Transcript Review Pipeline
When a learner closes a Socratic session (`POST /api/sessions/:id/close`):
1. The backend gathers all messages in the session created after `last_extracted_message_id` (preventing duplicate extraction if a session is reopened or inspected).
2. It pairs those turns with session subskill deltas, misconceptions logged/resolved during the session, and existing flashcard fronts in the same topic (for semantic deduplication).
3. The LLM extracts a focused set of candidate flashcards, each anchored to a concrete `subskill_id`, `source_session_id`, and originating message IDs.

### 3.2 Flashcard Taxonomy

| Type (`card_type`) | Purpose |
| :--- | :--- |
| `concept` | Core definition, invariant, or mechanism in domain terms |
| `why_reasoning` | Causal explanation prompt (*"Why does X happen when Y?"*) |
| `prediction` | Predict output, behavior, or state transition for a concrete snippet/scenario |
| `misconception_trap` | Targets a mistake or edge case the learner hit during Socratic turns (*"Spot the flaw..."*) |
| `practical` | Short synthesis or applied task |

### 3.3 Session Wrap-Up & Curation Flow
- Closing a session opens a **Session Wrap-Up Drawer** showing:
  - Session summary (subskills advanced, misconceptions surfaced/resolved, turns completed).
  - Proposed candidate flashcards (`status = 'draft'`).
- The learner can **Accept All**, edit any card's `front`, `back`, `card_type`, or `subskill_id`, **Add Manual Card**, or **Discard** noisy cards before committing them (`status = 'active'`) to the spaced-repetition deck.

### 3.4 Spaced-Repetition Scheduler (FSRS v4.5)
- Powered by `ts-fsrs` on the server for deterministic scheduling and auditability.
- **Card Lifecycle States:** `new`, `learning`, `review`, `relearning` (plus `suspended` / `archived`).
- **Ratings:** `1: Again`, `2: Hard`, `3: Good`, `4: Easy`.
- **Study UX:**
  - Displays the card front (with full Markdown + syntax-highlighted `CodeBlock` support) and subskill context token.
  - Reveal answer (`Space`), then display predicted next review intervals above each rating button (`1–4` hotkeys).
  - Logs every review to `card_reviews` (`rating`, `elapsed_ms`, `state_before`, `state_after`, `stability_after`, `difficulty_after`, `reviewed_at`).
  - Maintains `consecutive_correct` on each flashcard (`+1` on `Good`/`Easy`, reset to `0` on `Again`; preserved without increment or reset policy-defined on `Hard`—specifically: `Again` resets `consecutive_correct = 0`, `Hard` keeps `consecutive_correct` unchanged while resetting `review` graduation eligibility if lapsed, `Good`/`Easy` increment `consecutive_correct`).

---

## 4. Part 3 Specification — Subskill Cohort Graduation & Topic Knowledgebase

### 4.1 Subskill Cohort Graduation Engine
Every `subskill` acts as a **cohort container** for all its active flashcards (`status = 'active'`).

A subskill cohort becomes eligible for Knowledgebase migration (`ready_to_migrate` → `migrated`) when **both** conditions hold:
1. The subskill has **`>= 1` active flashcard**, AND
2. **100% of active flashcards** in that subskill satisfy the active **Retention Threshold Policy**.

#### Configurable Retention Threshold Presets (Settings)

| Preset | Requirement per Active Card in Cohort | Intended Use |
| :--- | :--- | :--- |
| **Standard** *(Default)* | FSRS `state === 'review'`, `stability >= 3.0` days, `consecutive_correct >= 2` | Balanced long-term retention before committing to KB |
| **Strict** | FSRS `state === 'review'`, `stability >= 7.0` days, `consecutive_correct >= 3` | High-rigor mastery verification |
| **Rapid** *(Single-Session)* | `consecutive_correct >= 1` (`Good` or `Easy`) | Fast feedback loops, immediate verification, and demo/testing |

#### Incremental Re-Graduation (`update_pending`)
- If a learner later resumes the Topic (for example, pushing a subskill from `3/5` to `5/5`) and commits new flashcards to an already-`migrated` subskill:
  - The subskill's `kb_status` transitions to `update_pending` while existing KB content remains intact.
  - Once the newly added flashcards also pass the Retention Threshold Policy, incremental re-synthesis merges the new concepts and edge cases into that subskill's Knowledgebase section.

### 4.2 AI Knowledge Synthesis & Safe Merge
When a subskill cohort graduates (triggered automatically on the qualifying card review with a celebration `Toast`, or manually via **Synthesize Now** on `ready_to_migrate` cohorts):
1. The server collects:
   - All active/graduated flashcards in the subskill cohort,
   - Relevant Socratic explanation/check turns and resolved `misconceptions` for that subskill,
   - The topic's current `kb_articles.overview_markdown` and existing `kb_sections.body_markdown` (if updating).
2. The LLM produces structured JSON:
   - `section_title`: Clean heading aligned with the subskill name,
   - `body_markdown`: Concise conceptual synthesis, mental model, and concrete examples/code,
   - `pitfalls_markdown`: Dedicated **Pitfalls & Edge Cases** distilled from Socratic misconceptions and devil's-advocate checks,
   - `overview_delta_markdown`: Updated high-level topic summary/mental map,
   - `change_summary`: Human-readable changelog entry.
3. **Immutable Revision Snapshots:** Before applying any AI synthesis or user edit, the current section state is saved to `kb_revisions` (`trigger_type`: `'ai_initial'` | `'ai_merge'` | `'user_edit'` | `'restore'`).
4. **User Edit Preservation:** If `kb_sections.user_edited === 1`, the synthesis prompt receives the user-edited Markdown and is instructed to integrate newly mastered concepts and pitfalls **without deleting user-written paragraphs, notes, or callouts**. The resulting revision is tagged for optional 1-click diff inspection or restore.

### 4.3 Living Knowledgebase Capabilities
- **Hierarchical Navigation:** Topic catalog and per-topic `TreeList` organizing `Overview` + ordered `Subskill` sections + user-created custom sections.
- **Full-Text Search:** Instant SQLite `FTS5` search across article overviews, subskill bodies, pitfalls, and linked flashcard fronts.
- **Reading & Study Ergonomics:** Live right-hand Table of Contents (`Outline` driven by `useOutlineFromMarkdown`), `Breadcrumbs`, syntax-highlighted `CodeBlock`, `Banner` callouts for Pitfalls & Edge Cases, and `Citation`/`MetadataList` provenance linking each section back to its source Socratic sessions and graduated flashcards.
- **Inline Editing & Versioning:** Edit any section's Markdown inline, view revision history in a `Dialog`, and restore any prior snapshot in 1 click.
- **Markdown Export:** Download a single topic article (`.md` with YAML frontmatter) or export the entire Knowledgebase as a structured Markdown bundle (`.zip` / folder tree).
- **Feedback Loop:** Every topic and subskill includes a **"Drill in Socratic Studio"** action that launches/resumes a targeted Socratic session on that subskill.

---

## 5. Astryx Design System Specification (`v0.7.15`)

All frontend implementation must strictly follow [`AGENTS.md`](AGENTS.md) and Astryx v0.7.15 conventions.

### 5.1 CSS, Bundler & Theme Wiring
- **Base Imports (in app entry, e.g. `src/client/main.tsx`):**
  ```ts
  import "@astryxdesign/core/reset.css";
  import "@astryxdesign/core/astryx.css";
  import { themes, defaultThemeSlug } from "../../astryx-themes.js";
  ```
- **Root Providers:** Wrap the application in `<Theme theme={themes[activeTheme]} mode={colorMode}>` and `<LinkProvider>` (routing all navigation through `useLinkComponent()`).
- **StyleX Setup:** Configure `@stylexjs/rollup-plugin` in `vite.config.ts` targeting local application/template source files only (never `node_modules/@astryxdesign`).
- **Missing Icons Dependency:** Install `@heroicons/react@^2.2.0` as indicated by `npx astryx build`.

### 5.2 Template-First Screen Architecture

| Route | Screen | Primary Astryx Template | Core Astryx Components |
| :--- | :--- | :--- | :--- |
| `*` (Frame) | Persistent App Shell | `shell-side-nav` | `AppShell`, `SideNav`, `SideNavSection`, `SideNavItem`, `SideNavCollapseButton`, `MobileNav`, `CommandPalette`, `Toast` |
| `/` | Today / Overview | `dashboard-progress` | `Section`, `Grid`, `ProgressBar`, `List`, `ListItem`, `Table`, `Badge` (counts only), `StatusDot` |
| `/learn` | Socratic Studio Landing | `ai-chat-landing` | `Center`, `VStack`, `Heading`, `ChatComposer`, `SegmentedControl` (target `4/5` vs `5/5`), `List` (resumable topics) |
| `/learn/:topicId` | Active Socratic Session | `ai-chat` | `ChatLayout`, `ChatMessageList`, `ChatMessage`, `ChatMessageBubble`, `Markdown`, `CodeBlock`, `useStreamingText`, `ChatComposer`, `Toolbar`, `LayoutPanel` (Skill Map: `ProgressBar`, `ListItem`, `StatusDot`, `Token`, `Collapsible`) |
| `/review` | Decks, Cohorts & Cards | `table-filter` | `TabList` (`Due` / `Cohorts` / `All Cards`), `PowerSearch`, `Table`, `ProgressBar`, `Timestamp`, `Token` |
| `/review/study` | Flashcard Study Mode | `AppShell` + `Center` | `Center`, `VStack`, `Card` (active flashcard surface), `Markdown`, `CodeBlock`, `Citation`, `ButtonGroup`, `useHotkeys`, `ProgressBar` |
| *(Overlay)* | Post-Session Card Curation | Block: `Drawer` | `Drawer`, `DrawerHeader`, `List`, `ListItem`, `TextArea`, `Selector`, `Button` |
| `/kb` | Knowledgebase Catalog | `documentation` | `PowerSearch`, `List`, `ListItem`, `TreeList`, `EmptyState` |
| `/kb/:slug` | Living Topic Article | `documentation-technical` | `TreeList`, `Breadcrumbs`, `Heading`, `Markdown`, `Banner`, `Blockquote`, `MetadataList`, `Citation`, `TextArea`, `Dialog` (revisions), `Outline` (`useOutlineFromMarkdown`) |
| `/settings` | App & LLM Settings | `settings-sidebar` | `FormLayout`, `Field`, `FieldLabel`, `FieldStatus`, `Selector`, `TextInput`, `SegmentedControl`, `Button` |

### 5.3 Hard Design Rules & Verification Gate
- **No raw `<div>` or `<span>`** in application JSX; use layout and typography primitives (`AppShell`, `Layout`, `VStack`, `HStack`, `Stack`, `Grid`, `Center`, `Section`, `ScrollableArea`, `Text`, `Heading`).
- **No hardcoded `#hex` colors or raw `px` values**; style via component props first, then Astryx CSS tokens (`var(--color-*)`, `var(--spacing-*)`, `var(--radius-*)`).
- **Dense data as rows:** Topics, subskills, cards, and cohorts render as `Table` or `List`/`ListItem` rows—never Card-wrapped lists. `Card` is reserved for distinct single-focus widgets (such as the active flashcard in `/review/study`).
- **`Badge` for counts only:** Use `StatusDot` or `Token` for subskill states, cohort statuses, and card states.
- **Controlled inputs:** All form fields use `value` + `onChange`.
- **Mandatory Verification Gate:** Run `npx astryx doctor --built dist` before completing any implementation phase; resolve all reported violations before delivery.

---

## 6. Multi-Provider LLM Adapter Specification

### 6.1 Server-Side `LLMService` Interface
All AI capabilities run on the Node.js backend behind a unified TypeScript interface:

```ts
export type LLMProviderId = "gemini" | "anthropic" | "openai_compatible";

export interface LLMService {
  streamSocraticTurn(input: SocraticTurnInput): AsyncIterable<SocraticStreamEvent>;
  extractFlashcardsFromSession(input: FlashcardExtractionInput): Promise<CandidateFlashcard[]>;
  synthesizeSubskillSection(input: KnowledgeSynthesisInput): Promise<SynthesisResult>;
  testConnection(config: ProviderConfig): Promise<{ ok: boolean; latencyMs: number; model: string; error?: string }>;
}
```

### 6.2 Supported Providers
1. **Google Gemini (`@google/genai`):** Default/recommended models e.g. `gemini-2.5-pro` (Socratic & synthesis) / `gemini-2.5-flash` (fast extraction).
2. **Anthropic Claude (`@anthropic-ai/sdk`):** e.g. `claude-sonnet-4-5`.
3. **OpenAI / Ollama / OpenAI-Compatible (`openai` SDK):** Supports OpenAI cloud endpoints and local Ollama (`http://localhost:11434/v1`) via configurable `baseUrl`, `apiKey`, and `model`.

### 6.3 Configuration Precedence & Key Safety
- **Resolution Order:** Persisted overrides in SQLite `app_settings` → environment variables (`.env`: `LLM_PROVIDER`, `GEMINI_API_KEY`, `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `OPENAI_BASE_URL`, `LLM_MODEL`).
- **Security:** API keys are stored/read strictly on the backend. `GET /api/settings` returns masked state only (e.g., `{ configured: true, hint: "...a1b2" }`), never raw secrets.

---

## 7. Data Model (SQLite) & API Contract

### 7.1 SQLite Schema

#### `topics`
| Column | Type | Notes |
| :--- | :--- | :--- |
| `id` | `TEXT PK` | UUID |
| `slug` | `TEXT UNIQUE` | URL-safe slug for KB routing |
| `title` | `TEXT NOT NULL` | Topic title |
| `description` | `TEXT` | Initial user goal / scope |
| `target_level` | `INTEGER NOT NULL DEFAULT 4` | `4` (independent) or `5` (full mastery) |
| `tutor_phase` | `TEXT NOT NULL` | `'intent_guard' \| 'diagnostic' \| 'teaching' \| 'final_assessment' \| 'completed'` |
| `current_subskill_id` | `TEXT` | Active focus subskill |
| `difficulty_bias` | `INTEGER NOT NULL DEFAULT 0` | Adjusted via `harder` / `easier` commands |
| `created_at` / `updated_at` | `TEXT NOT NULL` | ISO-8601 timestamps |

#### `subskills`
| Column | Type | Notes |
| :--- | :--- | :--- |
| `id` | `TEXT PK` | UUID |
| `topic_id` | `TEXT FK -> topics.id` | Cascade delete |
| `parent_subskill_id` | `TEXT` | Optional 2-level hierarchy |
| `sort_order` | `INTEGER NOT NULL` | Display & KB order |
| `title` | `TEXT NOT NULL` | Subskill name |
| `level` | `INTEGER NOT NULL DEFAULT 0` | `0..5` |
| `independent_checks` | `INTEGER NOT NULL DEFAULT 0` | Count of checks at current level |
| `unprompted_recall_passed` | `INTEGER NOT NULL DEFAULT 0` | Boolean (`0`/`1`) for promotion guard |
| `kb_status` | `TEXT NOT NULL DEFAULT 'locked'` | `'locked' \| 'ready_to_migrate' \| 'migrated' \| 'update_pending'` |
| `updated_at` | `TEXT NOT NULL` | ISO-8601 timestamp |

#### `sessions`
| Column | Type | Notes |
| :--- | :--- | :--- |
| `id` | `TEXT PK` | UUID |
| `topic_id` | `TEXT FK -> topics.id` | Parent topic |
| `status` | `TEXT NOT NULL` | `'active' \| 'paused' \| 'closed'` |
| `focus_subskill_id` | `TEXT` | Optional targeted refresher subskill |
| `last_extracted_message_id` | `TEXT` | Watermark for incremental flashcard extraction |
| `summary_markdown` | `TEXT` | Generated session wrap-up summary |
| `started_at` / `closed_at` | `TEXT` | ISO-8601 timestamps |

#### `messages`
| Column | Type | Notes |
| :--- | :--- | :--- |
| `id` | `TEXT PK` | UUID |
| `session_id` | `TEXT FK -> sessions.id` | Parent session |
| `seq` | `INTEGER NOT NULL` | Monotonic order within session |
| `role` | `TEXT NOT NULL` | `'user' \| 'assistant' \| 'system'` |
| `content` | `TEXT NOT NULL` | Message Markdown |
| `subskill_id` | `TEXT` | Tagged subskill for turn provenance |
| `tutor_phase` | `TEXT` | Phase when turn occurred |
| `metadata_json` | `TEXT` | Structured tool events (checks, level deltas) |
| `created_at` | `TEXT NOT NULL` | ISO-8601 timestamp |

#### `misconceptions`
| Column | Type | Notes |
| :--- | :--- | :--- |
| `id` | `TEXT PK` | UUID |
| `topic_id` | `TEXT FK -> topics.id` | Parent topic |
| `subskill_id` | `TEXT FK -> subskills.id` | Target subskill |
| `session_id` | `TEXT FK -> sessions.id` | Originating session |
| `description` | `TEXT NOT NULL` | Concise statement of misconception |
| `resolved` | `INTEGER NOT NULL DEFAULT 0` | `0` open, `1` resolved |
| `created_at` / `resolved_at` | `TEXT` | ISO-8601 timestamps |

#### `flashcards`
| Column | Type | Notes |
| :--- | :--- | :--- |
| `id` | `TEXT PK` | UUID |
| `topic_id` | `TEXT FK -> topics.id` | Parent topic |
| `subskill_id` | `TEXT FK -> subskills.id` | Cohort membership key |
| `source_session_id` | `TEXT FK -> sessions.id` | Provenance |
| `card_type` | `TEXT NOT NULL` | `'concept' \| 'why_reasoning' \| 'prediction' \| 'misconception_trap' \| 'practical'` |
| `front` | `TEXT NOT NULL` | Prompt Markdown |
| `back` | `TEXT NOT NULL` | Answer & explanation Markdown |
| `status` | `TEXT NOT NULL` | `'draft' \| 'active' \| 'suspended' \| 'archived'` |
| `fsrs_state` | `TEXT NOT NULL DEFAULT 'new'` | `'new' \| 'learning' \| 'review' \| 'relearning'` |
| `due_at` | `TEXT NOT NULL` | Next scheduled review timestamp |
| `stability` | `REAL NOT NULL DEFAULT 0` | FSRS stability (days) |
| `difficulty` | `REAL NOT NULL DEFAULT 0` | FSRS difficulty |
| `elapsed_days` / `scheduled_days` | `INTEGER NOT NULL DEFAULT 0` | FSRS interval tracking |
| `reps` / `lapses` | `INTEGER NOT NULL DEFAULT 0` | Review & lapse counters |
| `consecutive_correct` | `INTEGER NOT NULL DEFAULT 0` | Cohort threshold streak |
| `last_review_at` | `TEXT` | Timestamp of latest review |
| `created_at` / `updated_at` | `TEXT NOT NULL` | ISO-8601 timestamps |

#### `card_reviews`
| Column | Type | Notes |
| :--- | :--- | :--- |
| `id` | `TEXT PK` | UUID |
| `flashcard_id` | `TEXT FK -> flashcards.id` | Reviewed card |
| `rating` | `INTEGER NOT NULL` | `1` (Again), `2` (Hard), `3` (Good), `4` (Easy) |
| `elapsed_ms` | `INTEGER` | Learner response time |
| `state_before` / `state_after` | `TEXT NOT NULL` | FSRS state transition |
| `stability_after` / `difficulty_after` | `REAL NOT NULL` | Post-review FSRS parameters |
| `reviewed_at` | `TEXT NOT NULL` | ISO-8601 timestamp |

#### `kb_articles`, `kb_sections`, `kb_revisions` & `kb_search_fts`
- **`kb_articles`:** `id`, `topic_id` (unique FK), `slug`, `title`, `overview_markdown`, `updated_at`.
- **`kb_sections`:** `id`, `article_id` (FK), `subskill_id` (nullable FK for custom user sections), `sort_order`, `title`, `body_markdown`, `pitfalls_markdown`, `source_session_ids_json`, `source_card_ids_json`, `user_edited` (`0`/`1`), `last_synthesized_at`, `updated_at`.
- **`kb_revisions`:** `id`, `section_id` (FK), `trigger_type` (`'ai_initial' | 'ai_merge' | 'user_edit' | 'restore'`), `change_summary`, `snapshot_title`, `snapshot_body_markdown`, `snapshot_pitfalls_markdown`, `created_at`.
- **`kb_search_fts`:** SQLite `FTS5` virtual table indexing `article_title`, `section_title`, `body_markdown`, `pitfalls_markdown` kept in sync on writes/merges.

#### `app_settings`
- Key-value table storing `llm_provider`, `llm_model`, `llm_base_url`, masked/encrypted or local server-side API keys, `retention_preset` (`'standard' | 'strict' | 'rapid'`), `theme_slug`, and `color_mode`.

### 7.2 REST & SSE API Contract

| Endpoint | Method | Purpose |
| :--- | :--- | :--- |
| `/api/topics` | `GET`, `POST` | List topics with mastery & cohort stats; create topic |
| `/api/topics/:id` | `GET`, `PATCH`, `DELETE` | Fetch topic, subskills, misconceptions, and session history |
| `/api/topics/:id/sessions` | `POST` | Start or resume a Socratic session (optional `focusSubskillId`) |
| `/api/sessions/:id/messages` | `POST` | Submit learner turn and stream tutor reply + state events via **SSE** |
| `/api/sessions/:id/close` | `POST` | Close session, run incremental transcript extraction, return draft cards |
| `/api/sessions/:id/cards/commit` | `POST` | Save curated/edited/manual flashcards as `active` FSRS cards |
| `/api/cards` | `GET` | Filterable card list (`topicId`, `subskillId`, `state`, `status`, `q`) |
| `/api/cards/due` | `GET` | Fetch due queue ordered by `due_at` + interval preview metadata |
| `/api/cards/:id/review` | `POST` | Apply FSRS rating (`1..4`), check cohort graduation, auto-synthesize if threshold met |
| `/api/cards/:id` | `PATCH`, `DELETE` | Edit card content/subskill/status or delete card |
| `/api/cohorts` | `GET` | List subskill cohorts with readiness (`passedCards / totalCards`) |
| `/api/cohorts/:subskillId/synthesize` | `POST` | Trigger or re-run Knowledgebase synthesis for a graduated subskill |
| `/api/kb` | `GET` | List KB articles and run `FTS5` queries (`?q=...`) |
| `/api/kb/:slug` | `GET` | Fetch full topic KB article, ordered sections, and provenance |
| `/api/kb/sections/:id` | `PATCH` | Save inline user edits (`user_edited = 1`) + create `kb_revisions` snapshot |
| `/api/kb/:slug/revisions` | `GET` | List section revision history |
| `/api/kb/:slug/revisions/:revId/restore` | `POST` | Restore a prior snapshot |
| `/api/kb/export` | `GET` | Download single topic `.md` (`?slug=...`) or full vault `.zip` bundle |
| `/api/settings` | `GET`, `PUT` | Read masked settings; update provider, retention preset, and UI theme |
| `/api/settings/test-llm` | `POST` | Verify configured LLM provider connectivity and latency |

---

## 8. Proposed Project Structure & Phased Roadmap

### 8.1 Target Directory Layout

```text
skilling/
├── .agents/skills/socratic-tutor/   # Canonical Socratic tutor skill specification
├── data/                            # Local SQLite database (gitignored)
├── src/
│   ├── shared/                      # Shared Zod schemas & TypeScript contracts
│   ├── server/
│   │   ├── db/                      # SQLite connection, migrations, FTS5 triggers
│   │   ├── llm/                     # Multi-provider adapter (Gemini, Anthropic, OpenAI/Ollama)
│   │   ├── socratic/                # Skill prompt builder, one-question validator, tool handlers
│   │   ├── flashcards/              # Transcript extractor & ts-fsrs scheduler
│   │   ├── kb/                      # Cohort graduation evaluator, synthesizer, Markdown exporter
│   │   └── routes/                  # REST + SSE API handlers
│   └── client/
│       ├── main.tsx                 # Astryx CSS, Theme, LinkProvider bootstrap
│       ├── shell/                   # shell-side-nav, CommandPalette, Toast host
│       ├── pages/
│       │   ├── DashboardPage.tsx    # dashboard-progress
│       │   ├── LearnLandingPage.tsx # ai-chat-landing
│       │   ├── SocraticStudio.tsx   # ai-chat + Skill Map panel
│       │   ├── ReviewPage.tsx       # table-filter + Study Mode + Curation Drawer
│       │   ├── KnowledgebasePage.tsx# documentation + documentation-technical
│       │   └── SettingsPage.tsx     # settings-sidebar
│       └── api/                     # Typed fetch + SSE client hooks
├── astryx-themes.js
├── vite.config.ts
├── package.json
└── SPEC.md
```

### 8.2 Phased Implementation Roadmap

1. **Phase 1 — Foundation, Shell & LLM Adapter**
   - Configure TypeScript, Vite + `@stylexjs/rollup-plugin`, Node API server, and SQLite schema/migrations.
   - Implement multi-provider `LLMService` (`@google/genai`, `@anthropic-ai/sdk`, `openai`) and `/api/settings`.
   - Scaffold Astryx `shell-side-nav` and `settings-sidebar` pages; verify `npx astryx doctor --built dist`.
2. **Phase 2 — Part 1: Socratic Studio**
   - Implement `socratic-tutor` state machine, intent guard, diagnostic/teaching/final-assessment prompt assembly, one-question enforcement, and structured tool synchronization.
   - Build `ai-chat-landing` and `ai-chat` Studio UI with SSE streaming, `Toolbar` commands, live Skill Map side panel, and resumable multi-session persistence.
3. **Phase 3 — Part 2: Post-Session Extraction & FSRS Review**
   - Implement incremental transcript flashcard extraction on session close and the Session Wrap-Up Curation `Drawer`.
   - Integrate `ts-fsrs` scheduling, interval previews, keyboard-driven `/review/study`, and cohort readiness tracking in `table-filter`.
4. **Phase 4 — Part 3: Cohort Graduation & Living Knowledgebase**
   - Implement Subskill Cohort Graduation rules (`Standard`, `Strict`, `Rapid`) and automatic/manual AI synthesis with `kb_revisions` snapshots and `user_edited` merge protection.
   - Build `documentation` catalog, `documentation-technical` article reader/editor, `FTS5` search, revision restore `Dialog`, `.md`/`.zip` export, and **"Drill in Socratic Studio"** loop.
5. **Phase 5 — End-to-End Verification & Polish**
   - Add automated unit/integration tests (FSRS transitions, cohort graduation thresholds, `socratic-tutor` state machine, KB merge/revision safety).
   - Verify full closed-loop flow end-to-end (`Topic -> Socratic Session -> Flashcards -> Rapid Cohort Graduation -> Knowledgebase -> Re-drill`), keyboard navigation, empty/error states, and final `npx astryx doctor --built dist` pass.
