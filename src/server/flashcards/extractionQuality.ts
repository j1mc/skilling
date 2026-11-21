import type {
  CandidateFlashcard,
  ExtractionTranscriptTurn,
  LearnerAnswerAssessment,
} from "../llm/types.js";

/** Cards the extractor rates below this confidence are dropped. */
export const MIN_CARD_CONFIDENCE = 0.6;

interface SourceMessage {
  role: "user" | "assistant" | "system";
  content: string;
  metadataJson: string | null;
}

interface StoredPatch {
  subskillCheck?: { passed?: boolean };
  misconceptions?: Array<{ resolved?: boolean }>;
}

const NO_ATTEMPT_PATTERNS: RegExp[] = [
  /\bi\s*(?:do\s*n[o']?t|dont)\s+know\b/i,
  /\b(?:i'?m|i\s+am)\s+not\s+sure\b/i,
  /\bno\s+idea\b/i,
  /\bnot\s+sure\b/i,
  /\bjust\s+tell\s+me\b/i,
  /\bi\s+(?:have\s+)?no\s+clue\b/i,
  /\bi\s+(?:can'?t|cannot)\s+remember\b/i,
  /^\s*(?:idk|dunno|skip|pass)\s*[.!?]*\s*$/i,
];

/**
 * True when a learner message is a non-attempt ("I don't know", "not sure",
 * "just tell me"). Only short messages qualify so a real answer that merely
 * contains "not sure about X, but..." is still treated as an attempt.
 */
export function isNoAttemptAnswer(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return true;
  if (trimmed.split(/\s+/).length > 14) return false;
  return NO_ATTEMPT_PATTERNS.some((re) => re.test(trimmed));
}

function parsePatches(metadataJson: string | null): StoredPatch[] {
  if (!metadataJson) return [];
  try {
    const parsed = JSON.parse(metadataJson) as { patches?: unknown };
    return Array.isArray(parsed.patches)
      ? (parsed.patches as StoredPatch[])
      : [];
  } catch {
    return [];
  }
}

/**
 * Assess one learner reply from the tutor's following turn. The tutor's
 * state patches (recorded on the assistant message that answers the
 * learner) are the authoritative live verdict on that reply.
 */
function assessLearnerReply(
  learnerText: string,
  nextAssistant: SourceMessage | undefined
): LearnerAnswerAssessment {
  const patches = nextAssistant ? parsePatches(nextAssistant.metadataJson) : [];
  const checks = patches
    .map((p) => p.subskillCheck)
    .filter((c): c is { passed?: boolean } => Boolean(c));
  const flaggedMisconception = patches.some((p) =>
    (p.misconceptions ?? []).some((m) => m.resolved !== true)
  );

  if (checks.some((c) => c.passed === false)) return "failed";
  if (flaggedMisconception) return "misconception_flagged";
  if (isNoAttemptAnswer(learnerText)) return "no_attempt";
  if (checks.some((c) => c.passed === true)) return "passed";
  return "unassessed";
}

/**
 * Convert raw session messages into an annotated transcript where speakers
 * are labelled tutor/learner and every learner reply carries the tutor's
 * verdict, so the extractor never mistakes a wrong reply for an answer key.
 */
export function buildExtractionTranscript(
  messages: SourceMessage[]
): ExtractionTranscriptTurn[] {
  const turns: ExtractionTranscriptTurn[] = [];
  messages.forEach((m, idx) => {
    if (m.role === "system") return;
    if (m.role === "assistant") {
      turns.push({ role: "assistant", content: m.content });
      return;
    }
    const nextAssistant = messages
      .slice(idx + 1)
      .find((n) => n.role !== "system");
    turns.push({
      role: "user",
      content: m.content,
      assessment: assessLearnerReply(
        m.content,
        nextAssistant?.role === "assistant" ? nextAssistant : undefined
      ),
    });
  });
  return turns;
}

function normalizeForCompare(text: string): string {
  return text
    .toLowerCase()
    .replace(/[`*_"'’“”.,;:!?()[\]{}-]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function tokenSet(text: string): Set<string> {
  return new Set(
    normalizeForCompare(text)
      .split(" ")
      .filter((t) => t.length > 2)
  );
}

/** Jaccard overlap of significant words; 1 means identical vocabularies. */
function wordOverlap(a: string, b: string): number {
  const sa = tokenSet(a);
  const sb = tokenSet(b);
  if (sa.size === 0 || sb.size === 0) return 0;
  let shared = 0;
  for (const t of sa) if (sb.has(t)) shared += 1;
  return shared / (sa.size + sb.size - shared);
}

/**
 * Deterministic safety net applied after the LLM returns cards:
 * - drop cards the model itself rated below MIN_CARD_CONFIDENCE;
 * - drop cards whose back is a non-answer ("I don't know");
 * - drop cards whose back essentially restates a learner reply the tutor
 *   judged wrong or that was a non-attempt (the original failure mode);
 * - drop fronts that duplicate an existing card or another candidate.
 */
export function filterExtractedCards(
  cards: CandidateFlashcard[],
  transcript: ExtractionTranscriptTurn[],
  existingFronts: string[]
): CandidateFlashcard[] {
  const unreliableLearnerReplies = transcript
    .filter(
      (t) =>
        t.role === "user" &&
        (t.assessment === "failed" ||
          t.assessment === "misconception_flagged" ||
          t.assessment === "no_attempt")
    )
    .map((t) => t.content)
    .filter((c) => normalizeForCompare(c).length > 0);

  const seenFronts = new Set(existingFronts.map(normalizeForCompare));
  const kept: CandidateFlashcard[] = [];

  for (const card of cards) {
    const front = card.front.trim();
    const back = card.back.trim();
    if (!front || !back) continue;
    if (
      typeof card.confidence === "number" &&
      card.confidence < MIN_CARD_CONFIDENCE
    ) {
      continue;
    }
    if (back.split(/\s+/).length <= 8 && isNoAttemptAnswer(back)) continue;
    if (
      unreliableLearnerReplies.some((reply) => wordOverlap(back, reply) >= 0.8)
    ) {
      continue;
    }
    const frontKey = normalizeForCompare(front);
    if (seenFronts.has(frontKey)) continue;
    seenFronts.add(frontKey);
    kept.push({ ...card, front, back });
  }
  return kept;
}
