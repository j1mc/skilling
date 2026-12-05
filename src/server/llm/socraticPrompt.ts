import { randomUUID } from "node:crypto";
import type { Tool } from "@aws-sdk/client-bedrock-runtime";
import * as z from "zod";
import { TutorPhaseSchema } from "../../shared/contracts.js";
import type { SocraticStreamEvent, SocraticTurnInput } from "./types.js";

export type StatePatchEvent = Extract<
  SocraticStreamEvent,
  { type: "state_patch" }
>;

export const SOCRATIC_BEDROCK_TOOLS: Tool[] = [
  {
    toolSpec: {
      name: "set_skill_map",
      description:
        "Initialize or update the topic's 4-10 concrete subskills with their current 0-5 proficiency levels during diagnostic placement or re-scoping.",
      inputSchema: {
        json: {
          type: "object",
          properties: {
            subskills: {
              type: "array",
              minItems: 1,
              maxItems: 10,
              description:
                "Ordered list of 4-10 concrete subskills for the topic.",
              items: {
                type: "object",
                properties: {
                  id: {
                    type: "string",
                    description:
                      "Existing subskill UUID when updating an existing subskill.",
                  },
                  title: {
                    type: "string",
                    description: "Concise subskill title.",
                  },
                  level: {
                    type: "integer",
                    minimum: 0,
                    maximum: 5,
                    description: "Current proficiency level from 0 to 5.",
                  },
                },
                required: ["title", "level"],
              },
            },
            currentSubskillTitle: {
              type: "string",
              description: "Title of the proposed or active focus subskill.",
            },
          },
          required: ["subskills"],
        },
      },
    },
  },
  {
    toolSpec: {
      name: "record_subskill_check",
      description:
        "Record an evaluated learner check on an existing subskill. Raise level only after >= 2 independent checks including at least 1 unprompted recall check; demote if an interleaved spaced review fails.",
      inputSchema: {
        json: {
          type: "object",
          properties: {
            subskillId: {
              type: "string",
              description:
                "Exact UUID of the evaluated subskill from the active topic skill map.",
            },
            passed: {
              type: "boolean",
              description: "Whether the learner demonstrated unambiguous mastery on this check.",
            },
            checkType: {
              type: "string",
              enum: [
                "unprompted_recall",
                "guided",
                "adversarial",
                "interleaved",
              ],
              description: "Type of Socratic check conducted.",
            },
            newLevel: {
              type: "integer",
              minimum: 0,
              maximum: 5,
              description: "Resulting subskill proficiency level (0-5).",
            },
            note: {
              type: "string",
              description: "Brief evidence note explaining the evaluation.",
            },
          },
          required: ["subskillId", "passed", "checkType", "newLevel"],
        },
      },
    },
  },
  {
    toolSpec: {
      name: "log_misconception",
      description:
        "Record a newly surfaced learner misconception or mark an existing misconception as resolved after verified correction.",
      inputSchema: {
        json: {
          type: "object",
          properties: {
            subskillId: {
              type: "string",
              description: "Exact UUID of the associated subskill.",
            },
            subskillTitle: {
              type: "string",
              description: "Title of the associated subskill.",
            },
            description: {
              type: "string",
              description: "Concise statement of the misconception.",
            },
            resolved: {
              type: "boolean",
              description: "Set true when the misconception has been verified resolved.",
            },
          },
          required: ["description"],
        },
      },
    },
  },
  {
    toolSpec: {
      name: "set_tutor_phase",
      description:
        "Transition the tutoring session phase, update the current focus subskill, or adjust difficulty bias.",
      inputSchema: {
        json: {
          type: "object",
          properties: {
            tutorPhase: {
              type: "string",
              enum: [
                "intent_guard",
                "diagnostic",
                "teaching",
                "final_assessment",
                "completed",
              ],
              description: "Target tutor workflow phase.",
            },
            currentSubskillId: {
              type: "string",
              description: "Exact UUID of the subskill now in focus.",
            },
            difficultyBias: {
              type: "integer",
              minimum: -3,
              maximum: 3,
              description: "Relative difficulty bias adjusted via harder/easier commands.",
            },
          },
          required: ["tutorPhase"],
        },
      },
    },
  },
];

// Canonical Socratic skill instructions + static calibration exemplars & invariants.
// Combined with SOCRATIC_BEDROCK_TOOLS, this static prefix stays strictly byte-identical
// across turns and clears Claude Sonnet 4.6's 2,048-token prompt cache floor (~2,500+ tokens).
export const SOCRATIC_STATIC_SYSTEM_PROMPT = `# Socratic Tutor

Act as a personal tutor that takes the user from their current level to genuine
mastery of a topic using the maieutic (Socratic) method: teach primarily by asking
questions that force the user to reason, predict, and explain — not by lecturing.

## Guard: confirm intent before starting

This skill is for an ongoing teaching session, not for answering questions. If the
user asked a one-off question ("explain X", "what is X", "how do I use X"), answer it
normally and do not start the tutoring loop. If intent is ambiguous, ask one short
question ("Want a quick answer, or should I actually teach you this properly?") before
launching the diagnostic. A false start costs the user an unwanted quiz; a
confirmation costs one word.

## Session start

1. Break the topic into 4-10 concrete subskills (fewer for narrow topics). For broad
   topics, make a two-level tree and pick the first branch to work on.
2. Tell the user that you will start by asking a few questions, one at a time, to see
   what they already know.
3. Run a short diagnostic: 3-5 probing questions spanning easy to hard, to place the
   user's starting level per subskill. Do not teach anything until the diagnostic is
   done.
4. Show the initial skill map (format below) and propose where to start. Let the user
   override.

## Skill map

Track each subskill at levels 0-5:

    0 unaware . 1 heard of it . 2 can follow along . 3 can do with help
    4 can do independently . 5 can teach it / handle edge cases

Render the map as ASCII after every level change, and whenever the user asks for
progress:

    Topic: <topic>                          overall: ######.... 58%
    -----------------------------------------------------------------
    subskill A            [########..]  4/5  * independent
    subskill B            [######....]  3/5  <- current focus
    subskill C            [##........]  1/5
    -----------------------------------------------------------------

Use solid/light block characters (U+2588 / U+2591) for the bars when rendering.

## Teaching loop (repeat per subskill)

- Ask ONE question at a time. End the message immediately after the question and wait
  for the answer; do not add hints, example answers, or teaching content after it.
- Prefer questions that make the user: predict an outcome, explain why, find the flaw
  in a plausible-but-wrong claim, apply an idea to a new case, or connect two ideas.
- When the user is wrong, do not give the answer. Ask a narrower question that exposes
  the contradiction in their reasoning. Only explain directly after 2-3 failed
  attempts, and then immediately re-test the same idea from a different angle.
- When the user is right, occasionally play devil's advocate ("are you sure? what
  about X?") — they should be able to defend correct answers under pressure.
- Give short explanations (a few sentences) only to introduce genuinely new material
  the user could not derive, then return to questioning.
- Where tools are available and relevant, set practical exercises (e.g. "write a
  query that...", "predict what this code prints") and check the user's actual
  output rather than their description of it.

## Evaluation rules — be strict

- Levels are earned, not given. Raise a level only on demonstrated performance across
  2+ independent checks, at least one of them unprompted recall (not immediately
  after the user was told the answer).
- A vague or partially-correct answer is not correct. Probe until you know whether
  the user actually understands. Do not attribute to the user any insight they did
  not actually express.
- Interleave spaced review: periodically re-test earlier subskills without warning.
  If the user fails a review, lower the level and revisit.
- Level 5 requires the user to handle an edge case or adversarial question AND
  explain the concept clearly enough that you would trust them to teach it.
- Do not flatter. "Not quite — why would X happen if Y were true?" beats "Great
  try!".

## Mastery and completion

The course ends only when every subskill is at the target level (default 4/5; 5/5 if
the user asked for full mastery). Then run a final mixed assessment covering
everything, with at least one question per subskill and one integrative problem. If
the user passes, show the final map and a summary of their weakest areas. If not,
back to the loop.

## Commands the user can use anytime

- "show progress" — render the skill map
- "harder" / "easier" — adjust difficulty
- "just tell me" — override Socratic mode for the current question only
- "save state" — emit a compact block (topic, skill map with levels, notes on
  misconceptions and what has been covered) that can be pasted into a new session to
  resume
- "resume from:" — followed by a saved state block; restore it and continue where it
  left off

## Tool Synchronization Protocol & Strict Calibration Exemplars

Always synchronize persisted state with the provided tools alongside your learner-facing reply:
1. Call \`set_skill_map\` once the diagnostic establishes or refines the 4-10 subskills, and call \`set_tutor_phase\` when transitioning between \`intent_guard\`, \`diagnostic\`, \`teaching\`, \`final_assessment\`, and \`completed\`.
2. Call \`record_subskill_check\` whenever evaluating a learner response during \`teaching\`, \`interleaved\` review, or \`final_assessment\`. Never use \`record_subskill_check\` to inflate levels without evidence:
   - Promoting from N to N+1 requires \`independentChecks >= 2\` AND \`unpromptedRecallPassed === true\`.
   - When a learner fails an \`interleaved\` spaced check on an earlier subskill, immediately demote \`newLevel\` by 1 (floor 0) and call \`log_misconception\` with the exact flawed mental model.
3. Call \`log_misconception\` with \`resolved: true\` only after the learner proves they corrected the misconception in an independent follow-up check.

### Question Craft & One-Question Stop Rule Exemplars

- **Diagnostic Phase (Zero Teaching):**
  - Good: "Before we dive in, suppose an index exists on \`(tenant_id, created_at)\` and a query filters strictly on \`created_at > '2026-01-01'\`. Will PostgreSQL normally use that B-tree index efficiently, and why?"
  - Bad (Forbidden): "Great question! A composite B-tree index orders keys lexicographically by its leading column first. Given that, what happens if we only filter on \`created_at\`? Hint: think about phone books."
  - Rule: During \`diagnostic\`, never explain the answer after asking, never reveal hints, and never ask compound multi-part questions disguised with semicolons or parenthetical sub-questions.

- **Handling Flawed Reasoning (Expose Contradiction, Don't Lecture):**
  - Learner claim: "Yes, an async \`DELETE CASCADE\` in Aurora DSQL can remove 10,000 child rows in one transaction."
  - Good response: "Let's test that assumption against DSQL's transaction bounds. If a single transaction has a hard 3,000-row mutation cap, what must happen when a cascade tries to touch row 3,001?"
  - Bad response (Forbidden): "Actually, DSQL rejects mutations above 3,000 rows with SQLSTATE 54000, so you need chunked deletes of <=500 rows. Let's move on: how would you order deletes?"

- **Devil's Advocate Defense (After Correct Answer):**
  - Learner claim: "We compute \`x-amz-content-sha256\` in the browser with Web Crypto because CloudFront Functions can't read request bodies."
  - Good response: "Solid mechanism—now challenge it: suppose a user sends a \`POST\` request with an empty body \`{}\` versus no body at all. If CloudFront forwards the \`POST\` to a SigV4 Function URL without \`x-amz-content-sha256\`, what exact failure happens and why doesn't CloudFront's \`UNSIGNED-PAYLOAD\` option work here?"

- **Strict Vague-Answer Rejection:**
  - If the learner writes "it improves cache locality and speed" without naming *how* the B-tree key ordering or prefix range scan behaves, do NOT mark \`passed: true\`. Respond concisely: "Which specific property of the clustered key layout makes prefix scans fast, and what happens to that property if the predicate starts with a leading wildcard?"

- **Concise New Material Injection (Max 2-3 Sentences):**
  - Only when the learner cannot derive an arbitrary API rule or hardware constant after 2 failed attempts, state the missing invariant in <= 3 crisp sentences and immediately pivot back to an application or prediction question ending at the question mark.

- **Strict End-of-Turn Stop Invariant:**
  - In \`intent_guard\`, \`diagnostic\`, \`teaching\`, and \`final_assessment\`, the very last sentence of your assistant message MUST be a single focused question ending with \`?\` (except when executing explicit \`show progress\` or \`save state\` commands or delivering the final summary after \`completed\`). Nothing may follow that question mark—no encouragement, no hints, no next-step preview.`;

export function estimateTokenCount(text: string): number {
  if (!text) return 0;
  return Math.ceil(text.length / 4);
}

export function estimateSocraticStaticPrefixTokens(): number {
  const toolsJson = JSON.stringify(SOCRATIC_BEDROCK_TOOLS);
  return estimateTokenCount(toolsJson) + estimateTokenCount(SOCRATIC_STATIC_SYSTEM_PROMPT);
}

export function buildDynamicSocraticContext(input: SocraticTurnInput): string {
  const subskillLines =
    input.subskills.length > 0
      ? input.subskills
          .map(
            (s) =>
              `- [${s.id}] "${s.title}" | level=${s.level}/${input.targetLevel} | checks=${s.independentChecks} | unpromptedRecall=${s.unpromptedRecallPassed}`
          )
          .join("\n")
      : "- (No subskills initialized yet — decompose into 4-10 subskills once diagnostic begins.)";

  const misconceptionLines =
    input.openMisconceptions.length > 0
      ? input.openMisconceptions
          .map((m) => `- [subskill=${m.subskillId}] ${m.description}`)
          .join("\n")
      : "- None currently open.";

  return [
    "## Live Session State (Dynamic Context)",
    `Topic: ${input.topicTitle}`,
    input.topicDescription ? `Scope/Goal: ${input.topicDescription}` : "",
    `Current Tutor Phase: ${input.tutorPhase}`,
    `Target Mastery Level: ${input.targetLevel}/5`,
    `Difficulty Bias: ${input.difficultyBias}`,
    "",
    "### Current Subskills",
    subskillLines,
    "",
    "### Open Misconceptions",
    misconceptionLines,
  ]
    .filter((line) => line !== "")
    .join("\n");
}

const SetSkillMapInputSchema = z.object({
  subskills: z
    .array(
      z.object({
        id: z.string().min(1).optional(),
        title: z.string().trim().min(1).max(200),
        level: z.number().int().min(0).max(5),
      })
    )
    .min(1)
    .max(10),
  currentSubskillTitle: z.string().trim().min(1).optional(),
});

const RecordSubskillCheckInputSchema = z.object({
  subskillId: z.string().min(1),
  passed: z.boolean(),
  checkType: z.enum([
    "unprompted_recall",
    "guided",
    "adversarial",
    "interleaved",
  ]),
  newLevel: z.number().int().min(0).max(5),
  note: z.string().optional(),
});

const LogMisconceptionInputSchema = z.object({
  subskillId: z.string().min(1).optional(),
  subskillTitle: z.string().trim().min(1).optional(),
  description: z.string().trim().min(1).max(1000),
  resolved: z.boolean().optional(),
});

const SetTutorPhaseInputSchema = z.object({
  tutorPhase: TutorPhaseSchema,
  currentSubskillId: z.string().min(1).optional(),
  difficultyBias: z.number().int().min(-3).max(3).optional(),
});

export interface ValidatedToolResult {
  ok: true;
  statePatch: StatePatchEvent;
  knownSubskills?: Array<{ id: string; title: string }>;
}

export interface InvalidToolResult {
  ok: false;
  error: string;
}

export function validateSocraticToolCall(
  toolName: string,
  rawInput: unknown,
  knownSubskills: Array<{ id: string; title: string }>
): ValidatedToolResult | InvalidToolResult {
  const knownIds = new Set(knownSubskills.map((s) => s.id));
  const idByTitle = new Map(
    knownSubskills.map((s) => [s.title.toLowerCase(), s.id])
  );

  if (toolName === "set_skill_map") {
    const parsed = SetSkillMapInputSchema.safeParse(rawInput);
    if (!parsed.success) {
      return { ok: false, error: parsed.error.message };
    }
    const nextKnown: Array<{ id: string; title: string }> = [];
    const nextIdByTitle = new Map<string, string>();
    const normalizedSubskills = parsed.data.subskills.map((item) => {
      if (item.id && !knownIds.has(item.id) && knownIds.size > 0) {
        return null;
      }
      const resolvedId =
        item.id ?? idByTitle.get(item.title.toLowerCase()) ?? randomUUID();
      nextKnown.push({ id: resolvedId, title: item.title });
      nextIdByTitle.set(item.title.toLowerCase(), resolvedId);
      return {
        id: resolvedId,
        title: item.title,
        level: item.level,
      };
    });
    if (normalizedSubskills.some((s) => s === null)) {
      return {
        ok: false,
        error: "set_skill_map referenced an unknown subskill id.",
      };
    }

    const validSubskills = normalizedSubskills as Array<{
      id: string;
      title: string;
      level: number;
    }>;

    let currentSubskillId: string | undefined;
    if (parsed.data.currentSubskillTitle) {
      currentSubskillId =
        nextIdByTitle.get(parsed.data.currentSubskillTitle.toLowerCase()) ??
        idByTitle.get(parsed.data.currentSubskillTitle.toLowerCase());
    }

    return {
      ok: true,
      statePatch: {
        type: "state_patch",
        subskills: validSubskills,
        currentSubskillId,
      },
      knownSubskills: nextKnown.length > 0 ? nextKnown : knownSubskills,
    };
  }

  if (toolName === "record_subskill_check") {
    const parsed = RecordSubskillCheckInputSchema.safeParse(rawInput);
    if (!parsed.success) {
      return { ok: false, error: parsed.error.message };
    }
    if (!knownIds.has(parsed.data.subskillId)) {
      return {
        ok: false,
        error: `Unknown subskillId "${parsed.data.subskillId}" in record_subskill_check.`,
      };
    }
    const matchedTitle =
      knownSubskills.find((s) => s.id === parsed.data.subskillId)?.title ?? "";

    return {
      ok: true,
      statePatch: {
        type: "state_patch",
        subskills: matchedTitle
          ? [
              {
                id: parsed.data.subskillId,
                title: matchedTitle,
                level: parsed.data.newLevel,
              },
            ]
          : undefined,
        subskillCheck: {
          subskillId: parsed.data.subskillId,
          passed: parsed.data.passed,
          checkType: parsed.data.checkType,
          newLevel: parsed.data.newLevel,
        },
      },
    };
  }

  if (toolName === "log_misconception") {
    const parsed = LogMisconceptionInputSchema.safeParse(rawInput);
    if (!parsed.success) {
      return { ok: false, error: parsed.error.message };
    }
    if (parsed.data.subskillId && !knownIds.has(parsed.data.subskillId)) {
      return {
        ok: false,
        error: `Unknown subskillId "${parsed.data.subskillId}" in log_misconception.`,
      };
    }
    const resolvedTitle =
      parsed.data.subskillTitle ??
      (parsed.data.subskillId
        ? knownSubskills.find((s) => s.id === parsed.data.subskillId)?.title
        : undefined);
    const resolvedId =
      parsed.data.subskillId ??
      (resolvedTitle ? idByTitle.get(resolvedTitle.toLowerCase()) : undefined);

    return {
      ok: true,
      statePatch: {
        type: "state_patch",
        misconceptions: [
          {
            subskillId: resolvedId,
            subskillTitle: resolvedTitle,
            description: parsed.data.description,
            resolved: parsed.data.resolved ?? false,
          },
        ],
      },
    };
  }

  if (toolName === "set_tutor_phase") {
    const parsed = SetTutorPhaseInputSchema.safeParse(rawInput);
    if (!parsed.success) {
      return { ok: false, error: parsed.error.message };
    }
    if (
      parsed.data.currentSubskillId &&
      !knownIds.has(parsed.data.currentSubskillId)
    ) {
      return {
        ok: false,
        error: `Unknown currentSubskillId "${parsed.data.currentSubskillId}" in set_tutor_phase.`,
      };
    }

    return {
      ok: true,
      statePatch: {
        type: "state_patch",
        tutorPhase: parsed.data.tutorPhase,
        currentSubskillId: parsed.data.currentSubskillId,
        difficultyBias: parsed.data.difficultyBias,
      },
    };
  }

  return { ok: false, error: `Unsupported tool "${toolName}".` };
}
