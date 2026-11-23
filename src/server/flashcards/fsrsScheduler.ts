import type { FsrsState, IntervalPreview, RetentionPreset } from "../../shared/contracts.js";
import type { FlashcardRecord } from "../db/types.js";

/**
 * Deterministic FSRS v4.5 parameters (default weight vector from open-spaced-repetition).
 * Power-law forgetting curve: R(t, S) = (1 + FACTOR * t / S) ^ DECAY,
 * where DECAY = -0.5 and FACTOR = 19 / 81 so R(S, S) = 0.90.
 */
const W = [
  0.4072, 1.1829, 3.1262, 15.4722, 7.2102, 0.5316, 1.0651, 0.0234, 1.616,
  0.1544, 1.0824, 1.9813, 0.0953, 0.2975, 2.2042, 0.2407, 2.9466,
] as const;

const DECAY = -0.5;
const FACTOR = 19 / 81;
const REQUEST_RETENTION = 0.9;
const MS_PER_MINUTE = 60_000;
const MS_PER_DAY = 86_400_000;
const MAX_INTERVAL_DAYS = 36_500;

export type FsrsRating = 1 | 2 | 3 | 4;

export interface ScheduledFsrsOutcome {
  rating: FsrsRating;
  stateBefore: FsrsState;
  stateAfter: FsrsState;
  dueAt: string;
  stabilityAfter: number;
  difficultyAfter: number;
  elapsedDays: number;
  scheduledDays: number;
  reps: number;
  lapses: number;
  consecutiveCorrect: number;
  intervalLabel: string;
}

function clamp(val: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, val));
}

function roundMetric(val: number): number {
  return Math.round(val * 1000) / 1000;
}

function initStability(rating: FsrsRating): number {
  return Math.max(0.1, W[rating - 1] ?? W[0]);
}

function initDifficulty(rating: FsrsRating): number {
  return clamp(W[4] - Math.exp(W[5] * (rating - 1)) + 1, 1, 10);
}

function linearDamping(deltaD: number, oldD: number): number {
  return (deltaD * (10 - oldD)) / 9;
}

function meanReversion(initialD4: number, currentD: number): number {
  return W[7] * initialD4 + (1 - W[7]) * currentD;
}

function nextDifficulty(d: number, rating: FsrsRating): number {
  const deltaD = -W[6] * (rating - 3);
  const nextD = d + linearDamping(deltaD, d);
  return clamp(meanReversion(initDifficulty(4), nextD), 1, 10);
}

function forgettingCurve(elapsedDays: number, stability: number): number {
  if (stability <= 0) return 0.9;
  return Math.pow(1 + (FACTOR * Math.max(0, elapsedDays)) / stability, DECAY);
}

function nextIntervalDays(stability: number): number {
  const raw =
    (stability / FACTOR) * (Math.pow(REQUEST_RETENTION, 1 / DECAY) - 1);
  return clamp(Math.round(raw), 1, MAX_INTERVAL_DAYS);
}

function nextRecallStability(
  d: number,
  s: number,
  r: number,
  rating: 2 | 3 | 4
): number {
  const hardPenalty = rating === 2 ? W[15] : 1;
  const easyBonus = rating === 4 ? W[16] : 1;
  const nextS =
    s *
    (1 +
      Math.exp(W[8]) *
        (11 - d) *
        Math.pow(s, -W[9]) *
        (Math.exp((1 - r) * W[10]) - 1) *
        hardPenalty *
        easyBonus);
  return clamp(nextS, 0.1, MAX_INTERVAL_DAYS);
}

function nextForgetStability(d: number, s: number, r: number): number {
  const nextS =
    W[11] *
    Math.pow(d, -W[12]) *
    (Math.pow(s + 1, W[13]) - 1) *
    Math.exp((1 - r) * W[14]);
  return clamp(Math.min(nextS, s), 0.1, MAX_INTERVAL_DAYS);
}

export function formatIntervalLabel(
  minutes: number | null,
  days: number
): string {
  if (minutes !== null && minutes < 1440) {
    if (minutes <= 1) return "1m";
    if (minutes < 60) return `${minutes}m`;
    const hours = Math.round(minutes / 60);
    return `${hours}h`;
  }
  if (days < 1) return "< 1d";
  if (days < 30) return `${days}d`;
  if (days < 365) {
    const months = Math.round((days / 30) * 10) / 10;
    return `${months}mo`;
  }
  const years = Math.round((days / 365) * 10) / 10;
  return `${years}y`;
}

export function meetsRetentionPreset(
  card: Pick<FlashcardRecord, "fsrsState" | "stability" | "consecutiveCorrect">,
  preset: RetentionPreset
): boolean {
  if (preset === "rapid") {
    return card.consecutiveCorrect >= 1;
  }
  if (preset === "strict") {
    return (
      card.fsrsState === "review" &&
      card.stability >= 7.0 &&
      card.consecutiveCorrect >= 3
    );
  }
  return (
    card.fsrsState === "review" &&
    card.stability >= 3.0 &&
    card.consecutiveCorrect >= 2
  );
}

export function scheduleFsrsReview(
  card: Pick<
    FlashcardRecord,
    | "fsrsState"
    | "stability"
    | "difficulty"
    | "reps"
    | "lapses"
    | "consecutiveCorrect"
    | "lastReviewAt"
  >,
  rating: FsrsRating,
  nowDate: Date = new Date()
): ScheduledFsrsOutcome {
  const stateBefore = card.fsrsState;
  const elapsedDays = card.lastReviewAt
    ? Math.max(
        0,
        Math.floor(
          (nowDate.getTime() - new Date(card.lastReviewAt).getTime()) /
            MS_PER_DAY
        )
      )
    : 0;

  let stabilityAfter: number;
  let difficultyAfter: number;

  if (stateBefore === "new" || card.stability <= 0 || card.difficulty <= 0) {
    stabilityAfter = initStability(rating);
    difficultyAfter = initDifficulty(rating);
  } else {
    const retrievability = forgettingCurve(elapsedDays, card.stability);
    difficultyAfter = nextDifficulty(card.difficulty, rating);
    stabilityAfter =
      rating === 1
        ? nextForgetStability(difficultyAfter, card.stability, retrievability)
        : nextRecallStability(
            difficultyAfter,
            card.stability,
            retrievability,
            rating
          );
  }

  let stateAfter: FsrsState;
  let scheduledDays = 0;
  let stepMinutes: number | null = null;
  let lapses = card.lapses;
  let consecutiveCorrect = card.consecutiveCorrect;

  if (rating === 1) {
    // Again resets streak and enters/returns to learning or relearning
    consecutiveCorrect = 0;
    lapses = stateBefore === "review" || stateBefore === "relearning" ? lapses + 1 : lapses;
    stateAfter = stateBefore === "new" || stateBefore === "learning" ? "learning" : "relearning";
    stepMinutes = 10;
  } else if (rating === 2) {
    // Hard preserves streak; promotes from new/learning to review only when interval >= 1d
    if (stateBefore === "new") {
      stateAfter = "learning";
      stepMinutes = 15;
    } else if (stateBefore === "learning" || stateBefore === "relearning") {
      stateAfter = "review";
      scheduledDays = Math.max(1, nextIntervalDays(stabilityAfter));
    } else {
      stateAfter = "review";
      scheduledDays = Math.max(1, nextIntervalDays(stabilityAfter));
    }
  } else if (rating === 3) {
    consecutiveCorrect += 1;
    if (stateBefore === "new" && elapsedDays === 0) {
      // Standard first Good graduates straight to short review or learning; keep 1d review so stability grows deterministically
      stateAfter = "review";
      scheduledDays = Math.max(1, nextIntervalDays(stabilityAfter));
    } else {
      stateAfter = "review";
      scheduledDays = Math.max(1, nextIntervalDays(stabilityAfter));
    }
  } else {
    // Easy (4) always graduates to review
    consecutiveCorrect += 1;
    stateAfter = "review";
    scheduledDays = Math.max(
      stateBefore === "new" ? 4 : 1,
      nextIntervalDays(stabilityAfter)
    );
  }

  const dueMs =
    stepMinutes !== null
      ? nowDate.getTime() + stepMinutes * MS_PER_MINUTE
      : nowDate.getTime() + scheduledDays * MS_PER_DAY;

  return {
    rating,
    stateBefore,
    stateAfter,
    dueAt: new Date(dueMs).toISOString(),
    stabilityAfter: roundMetric(stabilityAfter),
    difficultyAfter: roundMetric(difficultyAfter),
    elapsedDays,
    scheduledDays,
    reps: card.reps + 1,
    lapses,
    consecutiveCorrect,
    intervalLabel: formatIntervalLabel(stepMinutes, scheduledDays),
  };
}

export function previewFsrsIntervals(
  card: FlashcardRecord,
  cohortActiveCards: FlashcardRecord[],
  preset: RetentionPreset,
  nowDate: Date = new Date()
): Record<"1" | "2" | "3" | "4", IntervalPreview> {
  const otherCards = cohortActiveCards.filter((c) => c.id !== card.id);
  const allOtherPass = otherCards.every((c) => meetsRetentionPreset(c, preset));

  const build = (rating: FsrsRating): IntervalPreview => {
    const outcome = scheduleFsrsReview(card, rating, nowDate);
    const simulatedCard = {
      fsrsState: outcome.stateAfter,
      stability: outcome.stabilityAfter,
      consecutiveCorrect: outcome.consecutiveCorrect,
    };
    const graduatesCohort =
      cohortActiveCards.length > 0 &&
      allOtherPass &&
      meetsRetentionPreset(simulatedCard, preset);
    return {
      label: outcome.intervalLabel,
      scheduledDays: outcome.scheduledDays,
      graduatesCohort,
    };
  };

  return {
    "1": build(1),
    "2": build(2),
    "3": build(3),
    "4": build(4),
  };
}
