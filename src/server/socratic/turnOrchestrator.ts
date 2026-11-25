import type { TopicDetail } from "../../shared/contracts.js";
import type {
  DataStore,
  SubskillRecord,
  TopicRecord,
} from "../db/types.js";
import type { SocraticStreamEvent } from "../llm/types.js";

export type StatePatchEvent = Extract<
  SocraticStreamEvent,
  { type: "state_patch" }
>;

export async function buildTopicDetail(
  store: DataStore,
  topicId: string
): Promise<TopicDetail | null> {
  const topic = await store.getTopicRecordById(topicId);
  if (!topic) return null;

  const [subskills, misconceptions, sessions, kbEntries, kbSuggestions] =
    await Promise.all([
      store.listSubskillsByTopic(topicId),
      store.listMisconceptionsByTopic(topicId),
      store.listSessionsByTopic(topicId),
      store.listKbEntries({ topicId, limit: 200 }),
      store.listKbSuggestions({ topicId, status: "pending" }),
    ]);

  const activeSession =
    sessions.find((s) => s.status === "active") ??
    sessions.find((s) => s.status === "paused") ??
    sessions[0] ??
    null;

  const messages = await store.listMessagesByTopic(topicId, 100);

  return {
    topic,
    subskills,
    misconceptions,
    sessions,
    activeSession,
    messages,
    kbEntryCount: kbEntries.length,
    ownedKbEntryCount: kbEntries.filter((e) => e.topicId === topicId).length,
    pendingKbSuggestionCount: kbSuggestions.length,
  };
}

export function renderAsciiSkillMap(
  topic: TopicRecord,
  subskills: SubskillRecord[]
): string {
  if (subskills.length === 0) {
    return [
      `Topic: ${topic.title} (Target: ${topic.targetLevel}/5)`,
      "No subskills decomposed yet — answer diagnostic questions to build your map.",
    ].join("\n");
  }

  const totalPct = Math.round(
    (subskills.reduce((sum, s) => sum + s.level, 0) /
      (subskills.length * topic.targetLevel)) *
      100
  );
  const overallFilled = Math.max(0, Math.min(10, Math.round(totalPct / 10)));
  const overallBar = `${"█".repeat(overallFilled)}${"░".repeat(10 - overallFilled)}`;

  const lines = [
    "```text",
    `Topic: ${topic.title.padEnd(36)} overall: ${overallBar} ${Math.min(100, totalPct)}%`,
    "-------------------------------------------------------------------------",
    ...subskills.map((s) => {
      const filled = Math.max(0, Math.min(10, s.level * 2));
      const bar = `${"█".repeat(filled)}${"░".repeat(10 - filled)}`;
      const suffix =
        s.id === topic.currentSubskillId
          ? "<- current focus"
          : s.level >= topic.targetLevel
            ? "* target met"
            : "";
      return `${s.title.slice(0, 26).padEnd(27)} [${bar}]  ${s.level}/5  ${suffix}`.trimEnd();
    }),
    "```",
  ];
  return lines.join("\n");
}

export function buildPortableSaveStateBlock(params: {
  topic: TopicRecord;
  subskills: SubskillRecord[];
  openMisconceptions: string[];
}): string {
  const payload = {
    topic: params.topic.title,
    targetLevel: params.topic.targetLevel,
    tutorPhase: params.topic.tutorPhase,
    difficultyBias: params.topic.difficultyBias,
    subskills: params.subskills.map((s) => ({
      title: s.title,
      level: s.level,
      checks: s.independentChecks,
      recall: s.unpromptedRecallPassed,
    })),
    openMisconceptions: params.openMisconceptions,
  };

  return [
    "Here is your portable **Skilling** state snapshot. Paste `resume from:` followed by this block to restore your progress anywhere:",
    "",
    "```json",
    JSON.stringify(payload, null, 2),
    "```",
  ].join("\n");
}

export async function applyResumeStateCommand(params: {
  store: DataStore;
  topic: TopicRecord;
  content: string;
}): Promise<{ restored: boolean; summaryText: string }> {
  const rawAfterPrefix = params.content.replace(/^resume\s+from:\s*/i, "").trim();
  const jsonMatch = /\{[\s\S]*\}/.exec(rawAfterPrefix);
  if (!jsonMatch) {
    return { restored: false, summaryText: "" };
  }

  try {
    const parsed = JSON.parse(jsonMatch[0]) as {
      targetLevel?: unknown;
      tutorPhase?: unknown;
      difficultyBias?: unknown;
      subskills?: Array<{
        title?: string;
        level?: number;
        checks?: number;
        recall?: boolean;
      }>;
    };

    if (!Array.isArray(parsed.subskills) || parsed.subskills.length === 0) {
      return { restored: false, summaryText: "" };
    }

    const existing = await params.store.listSubskillsByTopic(params.topic.id);
    const existingByTitle = new Map(
      existing.map((s) => [s.title.toLowerCase(), s])
    );

    const saved = await params.store.upsertSubskills(
      params.topic.id,
      parsed.subskills
        .filter((s) => typeof s.title === "string" && s.title.trim())
        .map((s, idx) => {
          const title = s.title!.trim();
          const prev = existingByTitle.get(title.toLowerCase());
          return {
            id: prev?.id,
            sortOrder: prev?.sortOrder ?? idx,
            title,
            level: Math.max(0, Math.min(5, Number(s.level ?? 0))),
            independentChecks: Math.max(0, Number(s.checks ?? 0)),
            unpromptedRecallPassed: Boolean(s.recall),
            kbStatus: prev?.kbStatus ?? "locked",
          };
        })
    );

    const nextTarget = parsed.targetLevel === 5 ? 5 : params.topic.targetLevel;
    const nextBias =
      typeof parsed.difficultyBias === "number"
        ? Math.max(-3, Math.min(3, Math.round(parsed.difficultyBias)))
        : params.topic.difficultyBias;
    const firstFocus = saved[0]?.id ?? null;
    await params.store.updateTopic(params.topic.id, {
      targetLevel: nextTarget,
      difficultyBias: nextBias,
      tutorPhase:
        parsed.tutorPhase === "diagnostic" ||
        parsed.tutorPhase === "teaching" ||
        parsed.tutorPhase === "final_assessment" ||
        parsed.tutorPhase === "completed"
          ? parsed.tutorPhase
          : "teaching",
      currentSubskillId: firstFocus,
    });

    const refreshedTopic =
      (await params.store.getTopicRecordById(params.topic.id)) ?? params.topic;
    return {
      restored: true,
      summaryText: [
        `Restored state for **${refreshedTopic.title}** (${saved.length} subskills). Let's continue right where you left off.`,
        "",
        renderAsciiSkillMap(refreshedTopic, saved),
        "",
        saved[0]
          ? `Ready to resume on **${saved[0].title}** — what key invariant or edge case do you remember first?`
          : "Which subskill would you like to drill first?",
      ].join("\n"),
    };
  } catch {
    return { restored: false, summaryText: "" };
  }
}

export async function applySocraticStatePatches(params: {
  store: DataStore;
  topicId: string;
  sessionId: string;
  patches: StatePatchEvent[];
}): Promise<{
  topic: TopicRecord;
  subskills: SubskillRecord[];
  activeSubskillId: string | null;
}> {
  const { store, topicId, sessionId, patches } = params;
  let topic = (await store.getTopicRecordById(topicId))!;
  let subskills = await store.listSubskillsByTopic(topicId);

  for (const patch of patches) {
    // 1. Subskill map initialization or update
    if (patch.subskills && patch.subskills.length > 0 && !patch.subskillCheck) {
      const existingById = new Map(subskills.map((s) => [s.id, s]));
      const existingByTitle = new Map(
        subskills.map((s) => [s.title.toLowerCase(), s])
      );

      subskills = await store.upsertSubskills(
        topicId,
        patch.subskills.map((item, idx) => {
          const prev =
            (item.id ? existingById.get(item.id) : undefined) ??
            existingByTitle.get(item.title.toLowerCase());
          return {
            id: prev?.id ?? item.id,
            parentSubskillId: prev?.parentSubskillId ?? null,
            sortOrder: prev?.sortOrder ?? idx,
            title: item.title,
            level: Math.max(0, Math.min(5, Math.round(item.level))),
            independentChecks: prev?.independentChecks ?? 0,
            unpromptedRecallPassed: prev?.unpromptedRecallPassed ?? false,
            kbStatus: prev?.kbStatus ?? "locked",
          };
        })
      );

      if (
        (topic.tutorPhase === "intent_guard" ||
          topic.tutorPhase === "diagnostic") &&
        subskills.length >= 2 &&
        !patch.tutorPhase
      ) {
        topic =
          (await store.updateTopic(topicId, {
            tutorPhase:
              topic.tutorPhase === "intent_guard"
                ? "diagnostic"
                : topic.tutorPhase,
            currentSubskillId:
              patch.currentSubskillId ??
              topic.currentSubskillId ??
              subskills[0]?.id ??
              null,
          })) ?? topic;
      }
    }

    // 2. Evaluated check on an existing subskill
    if (patch.subskillCheck) {
      const updatedSub = await store.applySubskillCheck(patch.subskillCheck);
      if (updatedSub) {
        subskills = await store.listSubskillsByTopic(topicId);
      }
    }

    // 3. Misconception log/resolution
    if (patch.misconceptions && patch.misconceptions.length > 0) {
      for (const m of patch.misconceptions) {
        const targetSubskill =
          (m.subskillId
            ? subskills.find((s) => s.id === m.subskillId)
            : undefined) ??
          (m.subskillTitle
            ? subskills.find(
                (s) => s.title.toLowerCase() === m.subskillTitle!.toLowerCase()
              )
            : undefined) ??
          (topic.currentSubskillId
            ? subskills.find((s) => s.id === topic.currentSubskillId)
            : undefined) ??
          subskills[0];

        if (targetSubskill) {
          await store.upsertMisconception({
            topicId,
            subskillId: targetSubskill.id,
            sessionId,
            description: m.description,
            resolved: m.resolved,
          });
        }
      }
    }

    // 4. Phase / focus / difficulty transition
    if (
      patch.tutorPhase !== undefined ||
      patch.currentSubskillId !== undefined ||
      patch.difficultyBias !== undefined
    ) {
      topic =
        (await store.updateTopic(topicId, {
          tutorPhase: patch.tutorPhase,
          currentSubskillId:
            patch.currentSubskillId !== undefined
              ? patch.currentSubskillId
              : topic.currentSubskillId,
          difficultyBias: patch.difficultyBias,
        })) ?? topic;
    }
  }

  return {
    topic,
    subskills,
    activeSubskillId: topic.currentSubskillId ?? subskills[0]?.id ?? null,
  };
}
