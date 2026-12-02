import { ConverseCommand } from "@aws-sdk/client-bedrock-runtime";
import { afterEach, describe, expect, it } from "vitest";
import { DEFAULT_BEDROCK_EXTRACTION_MODEL } from "../src/shared/contracts.js";
import { openDatabase } from "../src/server/db/connection.js";
import {
  buildExtractionTranscript,
  filterExtractedCards,
  isNoAttemptAnswer,
} from "../src/server/flashcards/extractionQuality.js";
import {
  buildExtractionSystemPrompt,
  buildExtractionUserPayload,
} from "../src/server/llm/extractionPrompt.js";
import {
  createLLMService,
  resetLlmCircuitBreakersForTests,
} from "../src/server/llm/llmService.js";
import {
  resetBedrockStateForTests,
  resolveBedrockModelId,
  setBedrockClientForTests,
} from "../src/server/llm/providers/bedrockProvider.js";
import type { CandidateFlashcard } from "../src/server/llm/types.js";
import { resolveRuntimeLLMConfig } from "../src/server/settings/settingsRepo.js";

afterEach(() => {
  resetBedrockStateForTests();
  resetLlmCircuitBreakersForTests();
});

function msg(
  role: "user" | "assistant",
  content: string,
  patches?: unknown[]
) {
  return {
    role,
    content,
    metadataJson: patches ? JSON.stringify({ patches }) : null,
  };
}

// Mirrors the iptables exchange from the user's real session: wrong and
// "don't know" replies must never become card backs.
const SESSION = [
  msg("assistant", "How do you list the current iptables rules with line numbers?"),
  msg("user", "iptables -L --line-numbers"),
  msg("assistant", "Correct. If a DROP rule already exists and you append ACCEPT with -A, will it work?", [
    { subskillCheck: { subskillId: "s1", passed: true, checkType: "guided", newLevel: 2 } },
  ]),
  msg("user", "Yes, the ACCEPT rule will override the DROP rule."),
  msg("assistant", "Not quite. Rules are evaluated top-down and the first match wins.", [
    { subskillCheck: { subskillId: "s1", passed: false, checkType: "guided", newLevel: 2 } },
  ]),
  msg("user", "I think DNS is always the first thing to check."),
  msg("assistant", "On the same subnet by IP, DNS is irrelevant.", [
    { misconceptions: [{ subskillId: "s2", description: "Checks DNS before L2/L3 reachability", resolved: false }] },
  ]),
  msg("user", "I don't know that answer."),
  msg("assistant", "Noted. Active-backup uses one link at a time; LACP aggregates links and needs switch support."),
  msg("user", "Thanks, that makes sense"),
];

describe("Flashcard extraction transcript annotation", () => {
  it("labels each learner reply with the tutor's live verdict", () => {
    const transcript = buildExtractionTranscript(SESSION);
    const learner = transcript.filter((t) => t.role === "user");
    expect(learner.map((t) => t.assessment)).toEqual([
      "passed",
      "failed",
      "misconception_flagged",
      "no_attempt",
      "unassessed",
    ]);
    // Tutor turns never carry an assessment.
    expect(
      transcript.filter((t) => t.role === "assistant").every((t) => !t.assessment)
    ).toBe(true);
  });

  it("detects short non-attempts but not real answers that hedge", () => {
    expect(isNoAttemptAnswer("I'm not sure.")).toBe(true);
    expect(isNoAttemptAnswer("I don't know that answer.")).toBe(true);
    expect(isNoAttemptAnswer("idk")).toBe(true);
    expect(isNoAttemptAnswer("just tell me")).toBe(true);
    expect(
      isNoAttemptAnswer(
        "Not sure about the flag, but I would run ip route get 10.0.0.2 to see which interface and gateway the kernel picks for that destination"
      )
    ).toBe(false);
    expect(isNoAttemptAnswer("iptables -L --line-numbers")).toBe(false);
  });

  it("sends speaker roles, assessments and misconceptions to the model", () => {
    const transcript = buildExtractionTranscript(SESSION);
    const payload = JSON.parse(
      buildExtractionUserPayload({
        topicTitle: "Linux networking",
        subskills: [{ id: "s1", title: "Firewalling", level: 2 }],
        transcript,
        existingFronts: [],
        misconceptions: [
          { subskillId: "s2", description: "Checks DNS first", resolved: false },
        ],
      })
    ) as {
      subskills: Array<{ level: number }>;
      misconceptions: unknown[];
      transcript: Array<{ role: string; assessment?: string }>;
    };
    expect(payload.subskills[0]?.level).toBe(2);
    expect(payload.misconceptions).toHaveLength(1);
    expect(payload.transcript[3]).toMatchObject({ role: "user", assessment: "failed" });

    const prompt = buildExtractionSystemPrompt("Linux networking");
    expect(prompt).toMatch(/NEVER copy or paraphrase a learner reply/);
    expect(prompt).toMatch(/corrected_from_learner/);
    expect(prompt).toMatch(/confidence/);
  });
});

describe("Flashcard extraction quality filter", () => {
  const transcript = buildExtractionTranscript(SESSION);
  const base = { subskillId: "s1", cardType: "concept" as const };

  it("keeps corrected cards and drops learner-echo, non-answer, low-confidence and duplicate cards", () => {
    const cards: CandidateFlashcard[] = [
      {
        ...base,
        front: "An iptables INPUT chain already has a DROP rule. Does appending an ACCEPT rule with -A let the traffic through?",
        back: "No. iptables evaluates rules top-down and the first match wins, so the earlier DROP matches first. Insert the ACCEPT above it with -I.",
        answerBasis: "corrected_from_learner",
        confidence: 0.95,
      },
      {
        ...base,
        front: "Does a later ACCEPT rule override an earlier DROP rule?",
        back: "Yes, the ACCEPT rule will override the DROP rule.",
        answerBasis: "learner_correct",
        confidence: 0.9,
      },
      {
        ...base,
        front: "What is the difference between bonding active-backup and LACP?",
        back: "I don't know.",
        confidence: 0.9,
      },
      {
        ...base,
        front: "What MTU does LACP require?",
        back: "9000 bytes.",
        answerBasis: "model_knowledge",
        confidence: 0.3,
      },
      {
        ...base,
        front: "How do you list iptables rules with line numbers?",
        back: "iptables -L --line-numbers (add -v for counters, -n to skip DNS lookups).",
        answerBasis: "learner_correct",
        confidence: 0.9,
      },
      {
        ...base,
        front: "How do you list iptables rules with line numbers?",
        back: "Duplicate.",
      },
      {
        ...base,
        front: "Already existing card front",
        back: "Some answer that is fine.",
      },
    ];

    const kept = filterExtractedCards(cards, transcript, [
      "Already existing card front",
    ]);
    expect(kept.map((c) => c.front)).toEqual([
      cards[0]!.front,
      cards[4]!.front,
    ]);
  });

  it("keeps cards without confidence metadata (lenient for other providers)", () => {
    const kept = filterExtractedCards(
      [{ ...base, front: "Why is DNS irrelevant when pinging by IP?", back: "No name resolution happens when the destination is already an IP address." }],
      transcript,
      []
    );
    expect(kept).toHaveLength(1);
  });
});

describe("Flashcard extraction model defaults", () => {
  it("defaults Bedrock extraction to Amazon Ergo 1.0 and routes it via the extraction profile", () => {
    const db = openDatabase(":memory:");
    const env: NodeJS.ProcessEnv = { LLM_PROVIDER: "bedrock" };
    const cfg = resolveRuntimeLLMConfig(db, env, undefined, "extraction");
    expect(cfg.model).toBe(DEFAULT_BEDROCK_EXTRACTION_MODEL);
    expect(DEFAULT_BEDROCK_EXTRACTION_MODEL).toBe("us.amazon.ergo-1.0");

    const profileArn =
      "arn:aws:bedrock:us-east-1:123456789012:application-inference-profile/extraction-v3";
    expect(
      resolveBedrockModelId(
        { ...cfg, bedrockProfileArns: { extraction: profileArn } },
        "extraction",
        {}
      )
    ).toBe(profileArn);
    // A user override to another model bypasses the Ergo-backed profile.
    expect(
      resolveBedrockModelId(
        {
          ...cfg,
          model: "us.amazon.nova-lite-v1:0",
          bedrockProfileArns: { extraction: profileArn },
        },
        "extraction",
        {}
      )
    ).toBe("us.amazon.nova-lite-v1:0");
  });

  it("filters the model's cards end-to-end and sends the annotated transcript", async () => {
    const sentPayloads: string[] = [];
    setBedrockClientForTests({
      async send(cmd) {
        if (!(cmd instanceof ConverseCommand)) throw new Error("unexpected");
        const content = cmd.input.messages?.[0]?.content?.[0];
        sentPayloads.push(content && "text" in content ? String(content.text) : "");
        return {
          output: {
            message: {
              role: "assistant",
              content: [
                {
                  text: JSON.stringify({
                    cards: [
                      {
                        subskillId: "s1",
                        cardType: "misconception_trap",
                        front: "Does appending ACCEPT after an existing DROP rule allow the traffic?",
                        back: "No. First match wins, so the DROP matches first; insert ACCEPT above it with -I.",
                        answerBasis: "corrected_from_learner",
                        confidence: 0.92,
                      },
                      {
                        subskillId: "s1",
                        cardType: "concept",
                        front: "Does ACCEPT override DROP?",
                        back: "Yes, the ACCEPT rule will override the DROP rule.",
                        answerBasis: "learner_correct",
                        confidence: "0.8",
                      },
                      {
                        subskillId: "s1",
                        cardType: "concept",
                        front: "Guess card",
                        back: "A guess.",
                        answerBasis: "not-a-valid-basis",
                        confidence: 0.2,
                      },
                    ],
                  }),
                },
              ],
            },
          },
          usage: { inputTokens: 100, outputTokens: 30, totalTokens: 130 },
        } as never;
      },
    });

    const service = createLLMService(() => ({
      provider: "bedrock",
      model: DEFAULT_BEDROCK_EXTRACTION_MODEL,
      baseUrl: "",
      cloudMode: false,
      bedrockConfigured: true,
    }));

    const cards = await service.extractFlashcardsFromSession({
      topicTitle: "Linux networking",
      subskills: [{ id: "s1", title: "Firewalling", level: 2 }],
      transcript: buildExtractionTranscript(SESSION),
      existingFronts: [],
    });

    expect(cards).toHaveLength(1);
    expect(cards[0]).toMatchObject({
      cardType: "misconception_trap",
      answerBasis: "corrected_from_learner",
      confidence: 0.92,
    });
    expect(sentPayloads[0]).toContain('"assessment":"failed"');
    expect(sentPayloads[0]).toContain('"assessment":"no_attempt"');
  });
});
