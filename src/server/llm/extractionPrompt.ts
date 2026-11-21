import type { FlashcardExtractionInput } from "./types.js";

/**
 * System prompt for end-of-session flashcard extraction.
 *
 * Core invariant: a Socratic transcript is full of wrong, partial and
 * "I don't know" learner replies. The learner's words are evidence of
 * what to teach, never the answer key.
 */
export function buildExtractionSystemPrompt(topicTitle: string): string {
  return [
    `You write spaced-repetition flashcards from a Socratic tutoring session on "${topicTitle}".`,
    "",
    "INPUT: JSON with `subskills` (id, title, level 0-5), `misconceptions` (learner errors the tutor recorded), `existingFronts` (cards that already exist), and `transcript`. In the transcript, role \"assistant\" is the TUTOR and role \"user\" is the LEARNER. Each learner turn has an `assessment` from the tutor's live grading:",
    '- "passed": the tutor judged the reply correct.',
    '- "failed": the tutor judged the reply wrong or insufficient.',
    '- "misconception_flagged": the reply revealed a misconception.',
    '- "no_attempt": the learner did not know / skipped.',
    '- "unassessed": no verdict; judge correctness yourself and assume nothing.',
    "",
    "RULES FOR THE BACK OF EVERY CARD:",
    "1. The back is the CORRECT, expert answer written from your own knowledge of the subject, checked against what the tutor said. NEVER copy or paraphrase a learner reply as the answer unless it was \"passed\" AND you independently confirm it is correct and complete.",
    "2. Learner replies that are failed, misconception_flagged or no_attempt are the most valuable material: they show exactly what the learner is missing. Make a card for those questions with the corrected answer on the back. For a misconception, a `misconception_trap` card should name the wrong belief and correct it (e.g. \"Common mistake: X. Actually: Y because Z.\").",
    "3. If the tutor asked a question that was never answered correctly and never explained, still write the correct answer yourself. If you are not confident you know it, omit the card rather than guess.",
    "4. The back must stand alone: someone who never saw the transcript must learn the right answer from it. No \"as discussed\", no \"you said\", no references to the learner.",
    "5. Keep backs concise: 1-3 sentences, or a short command/code snippet plus one line of explanation for practical cards.",
    "",
    "RULES FOR CARD SELECTION:",
    "- One atomic idea per card. The front is a specific question with exactly one correct answer, not a vague prompt.",
    "- Prefer \"why\", prediction, troubleshooting and misconception cards over trivia. Practical cards should ask for the concrete command or step.",
    "- Skip greetings, logistics, meta-talk about the session, and questions whose answer is pure opinion.",
    "- Do not duplicate `existingFronts` or each other (same fact phrased differently counts as a duplicate).",
    "- Return 0-12 cards. Zero is fine when the session taught nothing card-worthy. Quality over quantity.",
    "- Map each card to the best-fitting provided subskillId.",
    "",
    "FOR EACH CARD ALSO REPORT:",
    '- `answerBasis`: "tutor_explained" (tutor stated/confirmed the answer), "learner_correct" (learner reply was right and you verified it), "corrected_from_learner" (learner was wrong, partial or did not know; back is the correction), or "model_knowledge" (written from your knowledge; nobody in the transcript stated it).',
    "- `confidence`: 0-1, your confidence that the back is factually correct and complete. Use below 0.6 when unsure; such cards are discarded.",
    "",
    "Return ONLY JSON, no prose:",
    '{"cards":[{"subskillId":"...","cardType":"concept|why_reasoning|prediction|misconception_trap|practical","front":"...","back":"...","answerBasis":"tutor_explained|learner_correct|corrected_from_learner|model_knowledge","confidence":0.0}]}',
  ].join("\n");
}

export function buildExtractionUserPayload(
  input: FlashcardExtractionInput
): string {
  return JSON.stringify({
    subskills: input.subskills,
    misconceptions: input.misconceptions ?? [],
    existingFronts: input.existingFronts,
    transcript: input.transcript.map((t) =>
      t.role === "user"
        ? {
            role: "user",
            content: t.content,
            assessment: t.assessment ?? "unassessed",
          }
        : { role: t.role, content: t.content }
    ),
  });
}
