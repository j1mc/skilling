import type {
  LearnIntakeInput,
  LearnIntakeResult,
  TutorPhase,
} from "../../shared/contracts.js";
import type { DataStore } from "../db/types.js";
import type { LLMService } from "./types.js";

const QUICK_QUESTION_PREFIX =
  /^(?:what\s+(?:is|are)|who\s+(?:is|are)|when\s+(?:is|was|did)|where\s+(?:is|are)|why\s+(?:does|do|is|are|did|would)|how\s+(?:does|do|can|to)|explain|define|summarize|difference\s+between|compare)\b/i;

const TUTOR_INTENT_KEYWORDS =
  /\b(?:teach\s+me|tutor\s+me|quiz\s+me|drill\s+me|help\s+me\s+master|want\s+to\s+learn|want\s+to\s+master|i\s+want\s+to\s+study|guide\s+me\s+through|socratic|diagnostic|mastery)\b/i;

const TOPIC_PREFIX_STRIP =
  /^(?:please\s+)?(?:i(?:'d|\s+would)?\s+like\s+to\s+|i\s+want\s+to\s+|help\s+me\s+)?(?:learn(?:\s+about)?|master|explore|study|understand|teach\s+me(?:\s+about)?|tutor\s+me(?:\s+on|\s+about)?|quiz\s+me(?:\s+on)?|drill\s+me(?:\s+on)?|explain|what\s+is|how\s+does)\s+/i;

const VAGUE_EXPLORATION_PATTERNS =
  /\b(?:not\s+sure\s+where\s+to\s+start|something\s+new|assess\s+my\s+goal|help\s+me\s+pick|overview\s+of\s+everything|broad\s+topic)\b/i;

export function deriveTopicTitleFromPrompt(rawPrompt: string): string {
  const cleaned = rawPrompt
    .trim()
    .replace(/[?!.]+$/g, "")
    .replace(TOPIC_PREFIX_STRIP, "")
    .replace(/\s+/g, " ")
    .trim();

  const candidate = cleaned || rawPrompt.trim();
  const capped =
    candidate.length > 80 ? `${candidate.slice(0, 77).trim()}...` : candidate;
  return capped.charAt(0).toUpperCase() + capped.slice(1);
}

export function isPureQuickQuestion(prompt: string): boolean {
  const normalized = prompt.trim();
  if (!normalized) return false;
  if (TUTOR_INTENT_KEYWORDS.test(normalized)) {
    return false;
  }
  return QUICK_QUESTION_PREFIX.test(normalized);
}

export function determineInitialTutorPhase(
  prompt: string,
  title: string
): TutorPhase {
  if (VAGUE_EXPLORATION_PATTERNS.test(prompt)) {
    return "intent_guard";
  }
  const wordCount = title
    .split(/\s+/)
    .map((w) => w.trim())
    .filter(Boolean).length;
  if (wordCount <= 2 && prompt.trim().length <= 28) {
    return "intent_guard";
  }
  return "diagnostic";
}

export async function assessLearningIntake(params: {
  store: DataStore;
  llmService: LLMService;
  input: LearnIntakeInput;
}): Promise<LearnIntakeResult> {
  const { store, llmService, input } = params;
  const trimmed = input.prompt.trim();
  const targetLevel = input.targetLevel === 5 ? 5 : 4;

  if (!input.forceCourse && isPureQuickQuestion(trimmed)) {
    const suggestedTitle = deriveTopicTitleFromPrompt(trimmed);
    if (llmService.answerQuickQuestion) {
      const quick = await llmService.answerQuickQuestion({ prompt: trimmed });
      return {
        mode: "quick_answer",
        answerMarkdown: quick.answerMarkdown,
        suggestedTitle: quick.suggestedTitle.trim() || suggestedTitle,
      };
    }

    // Fallback for test mocks that only implement streamSocraticTurn
    let fullText = "";
    for await (const ev of llmService.streamSocraticTurn({
      topicTitle: suggestedTitle,
      topicDescription: trimmed,
      targetLevel,
      tutorPhase: "intent_guard",
      difficultyBias: 0,
      subskills: [],
      openMisconceptions: [],
      history: [],
      userMessage: trimmed,
    })) {
      if (ev.type === "text_delta") {
        fullText += ev.delta;
      } else if (ev.type === "done" && ev.fullText) {
        fullText = ev.fullText;
      }
    }
    return {
      mode: "quick_answer",
      answerMarkdown: fullText.trim() || `Here is a concise overview of **${suggestedTitle}**.`,
      suggestedTitle,
    };
  }

  const title = deriveTopicTitleFromPrompt(trimmed);
  const initialPhase = determineInitialTutorPhase(trimmed, title);
  const topic = await store.createTopic({
    title,
    description: trimmed,
    targetLevel,
    tutorPhase: initialPhase,
  });
  const session = await store.createSession(topic.id, null);

  return {
    mode: "topic_created",
    topic,
    session,
    initialUserPrompt: trimmed,
  };
}
