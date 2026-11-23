import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createApiClient, type ClientSocraticStreamEvent } from "../src/client/api/client.js";
import { createAppServer } from "../src/server/app.js";
import { createRateLimiter } from "../src/server/auth/rateLimiter.js";
import { openDatabase } from "../src/server/db/connection.js";
import {
  meetsRetentionPreset,
  previewFsrsIntervals,
  scheduleFsrsReview,
} from "../src/server/flashcards/fsrsScheduler.js";
import { createLLMService } from "../src/server/llm/llmService.js";
import { openaiCompatibleProvider } from "../src/server/llm/providers/openaiCompatibleProvider.js";
import type { LLMService } from "../src/server/llm/types.js";

async function withTestServer(
  run: (
    baseUrl: string,
    client: ReturnType<typeof createApiClient>,
    advanceClockMs: (ms: number) => void
  ) => Promise<void>,
  llmService: LLMService
) {
  const db = openDatabase(":memory:");
  let nowMs = 1_795_000_000_000;
  const rateLimiter = createRateLimiter({ now: () => nowMs });
  const server = createAppServer({ db, env: {}, llmService, rateLimiter });
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  const client = createApiClient({ baseUrl });

  try {
    await run(baseUrl, client, (ms) => {
      nowMs += ms;
    });
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
    });
    db.close();
  }
}

function createScriptedLlmService(): {
  service: LLMService;
  calls: { synthesis: number; extraction: number };
} {
  const calls = { synthesis: 0, extraction: 0 };

  const service: LLMService = {
    async *streamSocraticTurn(input) {
      if (input.subskills.length === 0) {
        yield {
          type: "state_patch",
          tutorPhase: "diagnostic",
          subskills: [
            { id: "sub-mvcc", title: "MVCC Visibility Rules", level: 1 },
            { id: "sub-vacuum", title: "Autovacuum & Freeze", level: 0 },
          ],
          currentSubskillId: "sub-mvcc",
        };
        yield {
          type: "text_delta",
          delta: "Welcome! Let's diagnose your baseline.\n\n",
        };
        yield {
          type: "text_delta",
          delta: "How do PostgreSQL transactions determine tuple visibility?",
        };
        yield {
          type: "done",
          fullText:
            "Welcome! Let's diagnose your baseline.\n\nHow do PostgreSQL transactions determine tuple visibility?",
        };
        return;
      }

      const firstSub = input.subskills[0];
      if (!firstSub) {
        yield { type: "done", fullText: "No subskill selected." };
        return;
      }
      yield {
        type: "state_patch",
        tutorPhase: "teaching",
        currentSubskillId: firstSub.id,
        subskillCheck: {
          subskillId: firstSub.id,
          passed: true,
          checkType: "unprompted_recall",
          newLevel: Math.min(5, firstSub.level + 2),
        },
        misconceptions: [
          {
            subskillId: firstSub.id,
            description: "Confused xmin visibility with commit order alone",
            resolved: false,
          },
        ],
      };
      const text =
        "Solid reasoning on snapshots. What happens to dead tuple versions before VACUUM runs?";
      yield { type: "text_delta", delta: text };
      yield { type: "done", fullText: text };
    },

    async extractFlashcardsFromSession(input) {
      calls.extraction += 1;
      const targetSub = input.subskills[0]?.id ?? "missing";
      return [
        {
          subskillId: targetSub,
          cardType: "why_reasoning",
          front: "Why does PostgreSQL store both `xmin` and `xmax` on every heap tuple?",
          back: "To determine snapshot visibility per transaction ID without overwriting old versions in-place.",
        },
        {
          subskillId: targetSub,
          cardType: "misconception_trap",
          front: "True or False: `COMMIT` immediately reclaims dead tuple bytes in Postgres.",
          back: "False — `VACUUM` reclaims dead tuples whose `xmax` precedes all active transaction snapshots.",
        },
      ];
    },

    async planKbEntries(input) {
      calls.synthesis += 1;
      const targetSub =
        input.focusSubskillId ?? input.subskills[0]?.id ?? null;
      const existingTitles = new Set(
        input.existingEntries.map((e) => e.title.toLowerCase())
      );
      const suggestions = [
        {
          subskillId: targetSub,
          entryType: "concept" as const,
          subtype: null,
          targetEntryId: null,
          proposedTitle: "How PostgreSQL MVCC Determines Tuple Visibility",
          rationale: "Explains xmin, xmax, and snapshots directly from your session.",
        },
        {
          subskillId: targetSub,
          entryType: "reference" as const,
          subtype: "command" as const,
          targetEntryId: null,
          proposedTitle: "pg_stat_activity(1)",
          rationale: "Shared system view reference for spotting long transactions.",
        },
      ].filter((s) => !existingTitles.has(s.proposedTitle.toLowerCase()));
      return { suggestions };
    },

    async generateKbEntry(input) {
      calls.synthesis += 1;
      if (input.entryType === "task") {
        return {
          title: input.requestedTitle,
          shortDescription: "Step-by-step diagnosis for blocked vacuum cleanup.",
          appliesTo: ["PostgreSQL 16"],
          confidence: 0.91,
          body: {
            scenario: "Dead tuples accumulate despite autovacuum running.",
            doneWhen: "`n_dead_tup` drops and xmin horizon advances.",
            prerequisites: ["Read access to pg_stat_activity"],
            callouts: [
              {
                severity: "warning",
                title: "Snapshot pinning",
                body: "Idle in transaction connections hold back cleanup across all tables.",
              },
            ],
            steps: [
              {
                stepNumber: 1,
                title: "Check oldest active snapshot",
                instruction: "Query `pg_stat_activity` for old `backend_xmin` values.",
                command: "SELECT pid, state, backend_xmin FROM pg_stat_activity;",
                expectedOutput: {
                  text: " pid | state | backend_xmin\n 412 | idle in transaction | 10420",
                  annotations: [
                    {
                      marker: 1,
                      token: "backend_xmin",
                      explanation: "Oldest snapshot horizon held by session",
                    },
                  ],
                },
                branches: [
                  {
                    ifYouSee: "backend_xmin is old",
                    action: "Terminate or finish blocker",
                    goToStep: null,
                  },
                ],
              },
            ],
            verify: {
              description: "Confirm dead tuple count falls after vacuum.",
              command: "SELECT relname, n_dead_tup FROM pg_stat_user_tables;",
            },
            whyItWorked: "Releasing pinned snapshots lets autovacuum advance freeze horizon.",
            variations: [],
          },
          relatedLinks: [],
        };
      }
      if (input.entryType === "reference") {
        return {
          title: input.requestedTitle,
          shortDescription: "Live backend connection and XID horizon view.",
          appliesTo: ["PostgreSQL 14+"],
          confidence: 0.94,
          body: {
            name: input.requestedTitle,
            manualSection: "1",
            summaryLine: `${input.requestedTitle} — inspect active backends and xmin horizons`,
            synopsis: "SELECT pid, state, backend_xmin FROM pg_stat_activity;",
            description: "System view reporting one row per server process and its snapshot horizon.",
            options: [
              {
                option: "backend_xmin",
                meaning: "Oldest transaction ID visible to backend",
              },
            ],
            lookupRows: [],
            examples: [
              {
                description: "List sessions holding old snapshots",
                command: "SELECT pid, state, backend_xmin FROM pg_stat_activity ORDER BY age(backend_xmin) DESC;",
                output: {
                  text: " pid | state               | backend_xmin\n 412 | idle in transaction | 10420",
                  annotations: [
                    {
                      marker: 1,
                      token: "backend_xmin",
                      explanation: "Snapshot horizon held by idle session",
                    },
                  ],
                },
              },
            ],
            outputFields: [
              { field: "state", meaning: "Current execution state such as active or idle in transaction" },
            ],
            exitStatus: [],
            files: [],
            gotchas: [
              {
                severity: "note",
                title: "Privilege visibility",
                body: "Without superuser, non-owned queries show `<insufficient privilege>`.",
              },
            ],
          },
          relatedLinks: [],
        };
      }
      if (input.entryType === "glossary") {
        return {
          title: input.requestedTitle,
          shortDescription: "Heap tuple header field storing the creating transaction ID.",
          appliesTo: ["PostgreSQL 16"],
          confidence: 0.95,
          body: {
            term: input.requestedTitle,
            aliases: ["creating xid"],
            definition: "Transaction ID that inserted a specific heap tuple version.",
            inContextExample: "`SELECT xmin, * FROM accounts;`",
            distinctionNote: "Unlike `xmax`, `xmin` stays unchanged on UPDATE; the new row gets the new `xmin`.",
          },
          relatedLinks: [],
        };
      }
      return {
        title: input.requestedTitle,
        shortDescription: "PostgreSQL snapshot visibility compares tuple xmin and xmax against transaction snapshots.",
        appliesTo: ["PostgreSQL 16"],
        confidence: 0.92,
        body: {
          oneSentence: "Readers see committed heap versions created before their snapshot and deleted after it.",
          mentalModel: "Every row carries birth (`xmin`) and expiration (`xmax`) stamps evaluated per transaction snapshot.",
          howItWorksMarkdown: "PostgreSQL preserves multiple tuple versions so readers never block writers; `VACUUM` reclaims dead tuples later.",
          flowSteps: [
            { stage: "Insert", detail: "Writes `xmin = current_xid`, `xmax = 0`.", branch: "Committed before snapshot" },
          ],
          misconceptions: [
            {
              wrongBelief: "COMMIT immediately frees deleted tuple storage",
              reality: "`COMMIT` only marks status; `VACUUM` reclaims space once snapshots pass `xmax`.",
              fromYourSessions: true,
            },
          ],
          whyItMatters: "Long idle-in-transaction sessions pin snapshots and stall dead tuple cleanup.",
          callouts: [
            {
              severity: "important",
              title: "Glossary check",
              body: "Verify `xmin` versus `xmax` when inspecting bloated tables.",
            },
          ],
          checkYourself: [
            {
              question: "Does `COMMIT` reclaim dead heap tuples?",
              answer: "No — `VACUUM` reclaims them after older snapshots finish.",
            },
          ],
          interviewAngle: "Be ready to explain snapshot isolation and vacuum freezing.",
        },
        relatedLinks: [],
      };
    },

    async answerQuickQuestion(input) {
      return {
        answerMarkdown: `**Quick answer:** ${input.prompt} maps keys and nodes onto a logical hash ring to minimize key movement when nodes join or leave.`,
        suggestedTitle: "Consistent Hashing",
      };
    },

    async testConnection(config) {
      return {
        ok: true,
        provider: config.provider,
        model: config.model,
        latencyMs: 5,
        message: "Mock connected",
      };
    },
  };

  return { service, calls };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("FSRS v4.5 scheduler & cohort graduation thresholds", () => {
  it("schedules intervals deterministically, resets streak on Again, and previews graduation", () => {
    const start = new Date("2026-11-20T12:00:00.000Z");
    const newCard = {
      fsrsState: "new" as const,
      stability: 0,
      difficulty: 0,
      reps: 0,
      lapses: 0,
      consecutiveCorrect: 0,
      lastReviewAt: null,
    };

    const good1 = scheduleFsrsReview(newCard, 3, start);
    expect(good1.stateAfter).toBe("review");
    expect(good1.consecutiveCorrect).toBe(1);
    expect(good1.scheduledDays).toBeGreaterThanOrEqual(1);
    expect(good1.stabilityAfter).toBeGreaterThan(2);

    const rapidPass = meetsRetentionPreset(
      {
        fsrsState: good1.stateAfter,
        stability: good1.stabilityAfter,
        consecutiveCorrect: good1.consecutiveCorrect,
      },
      "rapid"
    );
    expect(rapidPass).toBe(true);

    // Advance 5 days and rate Good again -> clears Standard preset (stability >= 3, streak >= 2)
    const day5 = new Date(start.getTime() + 5 * 86_400_000);
    const good2 = scheduleFsrsReview(
      {
        fsrsState: good1.stateAfter,
        stability: good1.stabilityAfter,
        difficulty: good1.difficultyAfter,
        reps: good1.reps,
        lapses: good1.lapses,
        consecutiveCorrect: good1.consecutiveCorrect,
        lastReviewAt: start.toISOString(),
      },
      3,
      day5
    );
    expect(good2.consecutiveCorrect).toBe(2);
    expect(
      meetsRetentionPreset(
        {
          fsrsState: good2.stateAfter,
          stability: good2.stabilityAfter,
          consecutiveCorrect: good2.consecutiveCorrect,
        },
        "standard"
      )
    ).toBe(true);

    // Rating Again (1) resets consecutiveCorrect to 0 and increments lapses
    const lapsed = scheduleFsrsReview(
      {
        fsrsState: good2.stateAfter,
        stability: good2.stabilityAfter,
        difficulty: good2.difficultyAfter,
        reps: good2.reps,
        lapses: good2.lapses,
        consecutiveCorrect: good2.consecutiveCorrect,
        lastReviewAt: day5.toISOString(),
      },
      1,
      day5
    );
    expect(lapsed.consecutiveCorrect).toBe(0);
    expect(lapsed.lapses).toBe(1);
    expect(lapsed.stateAfter).toBe("relearning");

    // previewFsrsIntervals signals graduatesCohort on Good/Easy when other cohort cards pass
    const previews = previewFsrsIntervals(
      {
        id: "card-1",
        topicId: "t1",
        subskillId: "s1",
        sourceSessionId: "sess-1",
        cardType: "concept",
        front: "Q",
        back: "A",
        status: "active",
        fsrsState: "new",
        dueAt: start.toISOString(),
        stability: 0,
        difficulty: 0,
        elapsedDays: 0,
        scheduledDays: 0,
        reps: 0,
        lapses: 0,
        consecutiveCorrect: 0,
        lastReviewAt: null,
        createdAt: start.toISOString(),
        updatedAt: start.toISOString(),
      },
      [
        {
          id: "card-1",
          topicId: "t1",
          subskillId: "s1",
          sourceSessionId: "sess-1",
          cardType: "concept",
          front: "Q",
          back: "A",
          status: "active",
          fsrsState: "new",
          dueAt: start.toISOString(),
          stability: 0,
          difficulty: 0,
          elapsedDays: 0,
          scheduledDays: 0,
          reps: 0,
          lapses: 0,
          consecutiveCorrect: 0,
          lastReviewAt: null,
          createdAt: start.toISOString(),
          updatedAt: start.toISOString(),
        },
      ],
      "rapid",
      start
    );
    expect(previews["1"].graduatesCohort).toBe(false);
    expect(previews["3"].graduatesCohort).toBe(true);
    expect(previews["4"].graduatesCohort).toBe(true);
  });
});

describe("External provider <skilling_patch> envelope parser", () => {
  it("extracts leading <skilling_patch> tool blocks into state_patch events without leaking tags to prose", async () => {
    vi.spyOn(openaiCompatibleProvider, "streamText").mockImplementation(
      async function* () {
        yield '<skilling_patch>{"tool":"set_skill_map","input":{"subskills":[{"title":"Ring Partitioning","level":1}]}}</skilling_patch>';
        yield '\n<skilling_patch>{"tool":"set_tutor_phase","input":{"tutorPhase":"teaching"}}</skilling_patch>\n';
        yield "How does virtual node count affect ";
        yield "load variance?";
      }
    );

    const llm = createLLMService(() => ({
      provider: "openai_compatible",
      model: "gpt-4.1",
      baseUrl: "http://localhost:11434/v1",
    }));

    const events = [];
    for await (const ev of llm.streamSocraticTurn({
      topicTitle: "Consistent Hashing",
      topicDescription: "Distributed partitioning",
      targetLevel: 4,
      tutorPhase: "diagnostic",
      difficultyBias: 0,
      subskills: [],
      openMisconceptions: [],
      history: [],
      userMessage: "Start",
    })) {
      events.push(ev);
    }

    const patches = events.filter((e) => e.type === "state_patch");
    expect(patches).toHaveLength(2);
    expect(patches[0]).toMatchObject({
      type: "state_patch",
      subskills: [{ title: "Ring Partitioning", level: 1 }],
    });
    expect(patches[1]).toMatchObject({
      type: "state_patch",
      tutorPhase: "teaching",
    });

    const done = events.find((e) => e.type === "done");
    expect(done).toBeDefined();
    if (done && done.type === "done") {
      expect(done.fullText).toBe("How does virtual node count affect load variance?");
      expect(done.fullText).not.toContain("<skilling_patch>");
    }
  });
});

describe("End-to-end Learning Loop: Intake -> Studio -> Curation & Auto-Approve -> FSRS -> KB", () => {
  it("handles quick answers without DB topics, Socratic state patches, early-exit vs curation commit, manual cards, FSRS auto-graduation, Synthesize Now, and KB editing/export", async () => {
    const { service, calls } = createScriptedLlmService();

    await withTestServer(async (_baseUrl, client, advanceClockMs) => {
      // 1. Pure quick question answers inline without creating any topic
      const quickRes = await client.submitLearnIntake({
        prompt: "What is consistent hashing?",
        targetLevel: 4,
      });
      expect(quickRes.mode).toBe("quick_answer");
      expect(quickRes.answerMarkdown).toContain("hash ring");
      expect((await client.listTopics()).topics).toHaveLength(0);

      // Turning the quick question into a Socratic topic creates topic + active session
      const converted = await client.submitLearnIntake({
        prompt: "PostgreSQL MVCC Internals",
        targetLevel: 4,
        forceCourse: true,
      });
      expect(converted.mode).toBe("topic_created");
      const topicId = converted.topic!.id;
      const session1Id = converted.session!.id;

      // 2. Turn 1: SSE streams text_delta + state_patch + persists subskills in SQLite
      const turn1Events: ClientSocraticStreamEvent[] = [];
      for await (const ev of client.streamSocraticTurn(session1Id, {
        content: "I want to master PostgreSQL MVCC.",
      })) {
        turn1Events.push(ev);
      }
      const done1 = turn1Events.find((e) => e.type === "done");
      expect(done1 && done1.type === "done" ? done1.topicDetail?.subskills.length : 0).toBe(2);

      // Early-exit guard (<2 user turns): closing pauses cleanly without extraction
      const earlyClose = await client.closeSession(session1Id);
      expect(earlyClose.summary.skippedEarlyExit).toBe(true);
      expect(earlyClose.draftCards).toHaveLength(0);
      expect(calls.extraction).toBe(0);

      // Reopen via startTopicSession + cross-session continuity preserves Turn 1 history
      const { session: session2 } = await client.startTopicSession(topicId);
      const turn2Events: ClientSocraticStreamEvent[] = [];
      for await (const ev of client.streamSocraticTurn(session2.id, {
        content: "Each transaction snapshot reads committed xmin visibility.",
      })) {
        turn2Events.push(ev);
      }
      const turn3Events: ClientSocraticStreamEvent[] = [];
      for await (const ev of client.streamSocraticTurn(session2.id, {
        content: "VACUUM cleans dead tuples after snapshots advance.",
      })) {
        turn3Events.push(ev);
      }
      const done3 = turn3Events.find((e) => e.type === "done");
      expect(done3 && done3.type === "done" ? done3.topicDetail?.subskills[0]?.level : 0).toBe(5);
      // Verify topicDetail includes messages across session1 + session2
      const detailAfterTurns = await client.getTopicDetail(topicId);
      expect(detailAfterTurns.messages.length).toBeGreaterThanOrEqual(6);

      // Deterministic commands: "show progress" & "save state" & "resume from:"
      advanceClockMs(60_000);
      const saveEvents: ClientSocraticStreamEvent[] = [];
      for await (const ev of client.streamSocraticTurn(session2.id, {
        content: "save state",
      })) {
        saveEvents.push(ev);
      }
      const saveDone = saveEvents.find((e) => e.type === "done");
      const saveText =
        saveDone && saveDone.type === "done" ? saveDone.fullText : "";
      expect(saveText).toContain("resume from:");

      const jsonMatch = /\{[\s\S]*\}/.exec(saveText);
      expect(jsonMatch).not.toBeNull();
      const resumeEvents: ClientSocraticStreamEvent[] = [];
      for await (const ev of client.streamSocraticTurn(session2.id, {
        content: `resume from: ${jsonMatch![0]}`,
      })) {
        resumeEvents.push(ev);
      }
      const resumeDone = resumeEvents.find((e) => e.type === "done");
      expect(
        resumeDone && resumeDone.type === "done" ? resumeDone.fullText : ""
      ).toContain("Restored state");

      // 3. Close Session 2 -> pauses with draft cards in Curation Drawer
      const closedWithDrafts = await client.closeSession(session2.id);
      expect(closedWithDrafts.autoCommitted).toBe(false);
      expect(closedWithDrafts.draftCards).toHaveLength(2);
      expect(calls.extraction).toBe(1);

      // Commit 1 edited AI draft + 1 user-created card in curation drawer
      const subMvcc = detailAfterTurns.subskills[0]!;
      const subVacuum = detailAfterTurns.subskills[1]!;
      const committed = await client.commitSessionCards(session2.id, {
        cards: [
          {
            id: closedWithDrafts.draftCards[0]!.id,
            subskillId: subMvcc.id,
            cardType: "why_reasoning",
            front: closedWithDrafts.draftCards[0]!.front,
            back: `${closedWithDrafts.draftCards[0]!.back} (Curated)`,
          },
          {
            subskillId: subMvcc.id,
            cardType: "practical",
            front: "Which system column holds the inserting XID?",
            back: "`xmin`.",
          },
        ],
      });
      expect(committed.session.status).toBe("closed");
      expect(committed.committedCards).toHaveLength(2);

      // 4. Enable rapid preset -> FSRS review graduates MVCC cohort automatically to KB!
      await client.updateSettings({ retentionPreset: "rapid", autoCommitCards: true });
      const dueBefore = await client.listDueCards({ topicId });
      expect(dueBefore.cards).toHaveLength(2);

      // Review card 1 (cohort not finished yet)
      const rev1 = await client.reviewCard(dueBefore.cards[0]!.id, { rating: 3 });
      expect(rev1.cohortReadyForKb).toBe(false);

      // Review card 2 -> 100% of MVCC cohort meets rapid threshold -> ready_to_migrate!
      const rev2 = await client.reviewCard(dueBefore.cards[1]!.id, { rating: 3 });
      expect(rev2.cohortReadyForKb).toBe(true);
      expect(rev2.cohort?.kbStatus).toBe("ready_to_migrate");

      // 5. Plan KB gaps (Pass 1) & generate structured KB pages directly (Pass 2)
      const callsBeforePlan = calls.synthesis;
      const planRes = await client.planKbEntries({
        topicId,
        subskillId: subMvcc.id,
      });
      expect(planRes.suggestions.length).toBeGreaterThanOrEqual(2);
      expect(calls.synthesis).toBe(callsBeforePlan + 1);

      const conceptSuggestion = planRes.suggestions.find(
        (s) => s.entryType === "concept"
      )!;
      const generatedConcept = await client.generateKbEntry({
        suggestionId: conceptSuggestion.id,
      });
      expect(generatedConcept.entry.entryType).toBe("concept");
      expect(generatedConcept.entry.status).toBe("published");
      expect("oneSentence" in generatedConcept.entry.body).toBe(true);
      expect(calls.synthesis).toBe(callsBeforePlan + 2);

      // Adding a new manual card on a migrated subskill flips kbStatus -> update_pending
      const manual = await client.createCard({
        topicId,
        subskillId: subMvcc.id,
        cardType: "concept",
        front: "What happens when XIDs wrap around 2B transactions?",
        back: "Autovacuum anti-wraparound freezes old `xmin` tuple headers.",
      });
      expect(manual.card.subskillKbStatus).toBe("update_pending");

      // Invalid cross-topic subskill rejected cleanly with 400
      const other = await client.createTopic({ title: "Other Topic", targetLevel: 4 });
      await expect(
        client.createCard({
          topicId: other.topic.id,
          subskillId: subMvcc.id,
          cardType: "concept",
          front: "Bad",
          back: "Mismatch",
        })
      ).rejects.toMatchObject({ status: 400 });

      // 6. Auto-commit setting end-to-end (settings.autoCommitCards === true)
      advanceClockMs(60_000);
      const { session: session3 } = await client.startTopicSession(topicId);
      for await (const _ev of client.streamSocraticTurn(session3.id, {
        content: "Turn A",
      })) {
        // consume
      }
      for await (const _ev of client.streamSocraticTurn(session3.id, {
        content: "Turn B",
      })) {
        // consume
      }
      const autoClosed = await client.closeSession(session3.id);
      expect(autoClosed.autoCommitted).toBe(true);
      expect(autoClosed.session.status).toBe("closed");
      expect(autoClosed.committedCards).toHaveLength(2);

      // 7. Typed KB: generate Task, shared Reference, and Glossary; browse Hub, Catalog, Glossary, Dismiss & Delete
      const taskPage = await client.generateKbEntry({
        entryType: "task",
        subtype: "troubleshooting",
        title: "Diagnose Blocked Vacuum Cleanup",
        topicId,
        subskillIds: [subVacuum.id],
      });
      expect(taskPage.entry.entryType).toBe("task");
      expect(taskPage.entry.topicId).toBe(topicId);

      const refPage = await client.generateKbEntry({
        entryType: "reference",
        subtype: "command",
        title: "pg_stat_activity(1)",
        topicId,
        subskillIds: [subMvcc.id],
      });
      expect(refPage.entry.entryType).toBe("reference");
      expect(refPage.entry.topicId).toBeNull();

      const glossaryPage = await client.generateKbEntry({
        entryType: "glossary",
        subtype: null,
        title: "xmin",
        topicId,
        subskillIds: [subMvcc.id],
      });
      expect(glossaryPage.entry.entryType).toBe("glossary");
      expect(glossaryPage.entry.topicId).toBeNull();

      const topicDetail = await client.getTopicDetail(topicId);
      const hub = await client.getKbTopicHub(topicDetail.topic.slug);
      expect(hub.entries.length).toBeGreaterThanOrEqual(4);
      expect(hub.subskills.some((s) => s.coverage.hasConcept)).toBe(true);

      const fetchedConcept = await client.getKbEntry(generatedConcept.entry.slug);
      expect("oneSentence" in fetchedConcept.entry.body).toBe(true);
      expect(fetchedConcept.usedInTopics.length).toBeGreaterThanOrEqual(1);

      const catalogConcept = await client.getKbCatalog({
        type: "concept",
        q: "snapshot",
      });
      expect(catalogConcept.hits.length).toBeGreaterThanOrEqual(1);

      const catalogRefSearch = await client.getKbCatalog({
        q: "ref:pg_stat_activity",
      });
      expect(
        catalogRefSearch.hits.some((h) => h.entryType === "reference")
      ).toBe(true);

      const glossaryList = await client.listKbGlossary();
      expect(glossaryList.items.some((g) => g.term === "xmin")).toBe(true);

      const refSuggestion = planRes.suggestions.find(
        (s) => s.entryType === "reference"
      );
      if (refSuggestion) {
        const dismissed = await client.dismissKbSuggestion(refSuggestion.id);
        expect(dismissed.suggestion.status).toBe("dismissed");
      }

      const deleted = await client.deleteKbEntry(taskPage.entry.id);
      expect(deleted.deleted).toBe(true);
    }, service);
  });
});
