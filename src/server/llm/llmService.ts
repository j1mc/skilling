import { z } from "zod";
import {
  CardTypeSchema,
  KbConceptBodySchema,
  KbEntrySubtypeSchema,
  KbEntryTypeSchema,
  KbGlossaryBodySchema,
  KbLinkRelationSchema,
  KbReferenceBodySchema,
  KbTaskBodySchema,
  type KbEntryBody,
  type KbEntryType,
  type LLMProviderId,
  type TestLLMResult,
} from "../../shared/contracts.js";
import { HttpError } from "../httpUtils.js";
import { isProviderConfigured } from "../settings/settingsRepo.js";
import { assertSpendCircuitClosed } from "../settings/ssmSecretsCache.js";
import { filterExtractedCards } from "../flashcards/extractionQuality.js";
import {
  buildExtractionSystemPrompt,
  buildExtractionUserPayload,
} from "./extractionPrompt.js";
import { formatProviderError } from "./jsonUtils.js";
import {
  buildKbPlanSystemPrompt,
  buildKbPlanUserPayload,
  buildKbWriteSystemPrompt,
  buildKbWriteUserPayload,
} from "./kbPrompt.js";
import { anthropicProvider } from "./providers/anthropicProvider.js";
import {
  bedrockProvider,
  streamBedrockSocraticTurn,
} from "./providers/bedrockProvider.js";
import { geminiProvider } from "./providers/geminiProvider.js";
import { openaiCompatibleProvider } from "./providers/openaiCompatibleProvider.js";
import {
  buildDynamicSocraticContext,
  SOCRATIC_STATIC_SYSTEM_PROMPT,
  validateSocraticToolCall,
} from "./socraticPrompt.js";
import type {
  CandidateFlashcard,
  FlashcardExtractionInput,
  KbGeneratedEntryResult,
  KbGenerateEntryInput,
  KbPlanInput,
  KbPlanResult,
  LLMService,
  LLMTaskKind,
  ProviderAdapter,
  QuickAnswerInput,
  QuickAnswerResult,
  ResolvedLLMConfig,
  SocraticStreamEvent,
  SocraticTurnInput,
} from "./types.js";

const PROVIDERS: Record<LLMProviderId, ProviderAdapter> = {
  bedrock: bedrockProvider,
  openrouter: openaiCompatibleProvider,
  gemini: geminiProvider,
  anthropic: anthropicProvider,
  openai_compatible: openaiCompatibleProvider,
};

const DEFAULT_TTFB_TIMEOUT_MS = 12_000;
const DEFAULT_MAX_TURN_DURATION_MS = 95_000;
const DEFAULT_CIRCUIT_FAILURE_THRESHOLD = 3;
const DEFAULT_CIRCUIT_OPEN_MS = 60_000;

interface ModelCircuitState {
  consecutiveFailures: number;
  openUntil: number;
}

const modelCircuits = new Map<string, ModelCircuitState>();

export function resetLlmCircuitBreakersForTests(): void {
  modelCircuits.clear();
}

function circuitKey(config: ResolvedLLMConfig): string {
  return `${config.provider}:${config.model}`;
}

function isModelCircuitOpen(config: ResolvedLLMConfig, nowMs = Date.now()): boolean {
  const entry = modelCircuits.get(circuitKey(config));
  if (!entry) return false;
  if (nowMs < entry.openUntil) return true;
  if (entry.openUntil > 0 && nowMs >= entry.openUntil) {
    modelCircuits.delete(circuitKey(config));
  }
  return false;
}

function recordModelSuccess(config: ResolvedLLMConfig): void {
  modelCircuits.delete(circuitKey(config));
}

function recordModelTransientFailure(
  config: ResolvedLLMConfig,
  threshold: number,
  openMs: number,
  nowMs = Date.now()
): void {
  const key = circuitKey(config);
  const current = modelCircuits.get(key) ?? {
    consecutiveFailures: 0,
    openUntil: 0,
  };
  const nextFailures = current.consecutiveFailures + 1;
  modelCircuits.set(key, {
    consecutiveFailures: nextFailures,
    openUntil: nextFailures >= threshold ? nowMs + openMs : 0,
  });
}

class TtfbTimeoutError extends Error {
  constructor(ms: number) {
    super(`Upstream LLM TTFB timed out after ${ms}ms.`);
    this.name = "TTFBTimeoutError";
  }
}

export function isTransientFailoverError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  if (err instanceof HttpError) return false;

  const record = err as {
    name?: unknown;
    code?: unknown;
    status?: unknown;
    statusCode?: unknown;
    $metadata?: { httpStatusCode?: number };
    message?: unknown;
  };

  const name = typeof record.name === "string" ? record.name : "";
  const code = typeof record.code === "string" ? record.code : "";
  const message = typeof record.message === "string" ? record.message : "";
  const httpStatus =
    typeof record.status === "number"
      ? record.status
      : typeof record.statusCode === "number"
        ? record.statusCode
        : typeof record.$metadata?.httpStatusCode === "number"
          ? record.$metadata.httpStatusCode
          : undefined;

  if (
    name === "ValidationException" ||
    name === "AccessDeniedException" ||
    name === "UnauthorizedException"
  ) {
    return false;
  }

  if (
    httpStatus === 400 ||
    httpStatus === 401 ||
    httpStatus === 403 ||
    httpStatus === 404 ||
    httpStatus === 422
  ) {
    return false;
  }

  if (
    name === "ThrottlingException" ||
    name === "ServiceUnavailableException" ||
    name === "ModelTimeoutException" ||
    name === "InternalServerException" ||
    name === "ModelStreamErrorException" ||
    name === "TTFBTimeoutError" ||
    name === "TimeoutError"
  ) {
    return true;
  }

  if (
    httpStatus === 429 ||
    httpStatus === 500 ||
    httpStatus === 502 ||
    httpStatus === 503 ||
    httpStatus === 504 ||
    httpStatus === 529
  ) {
    return true;
  }

  if (
    code === "ECONNRESET" ||
    code === "ETIMEDOUT" ||
    code === "ECONNREFUSED" ||
    code === "EPIPE" ||
    code === "UND_ERR_CONNECT_TIMEOUT"
  ) {
    return true;
  }

  return /(?:ThrottlingException|ServiceUnavailableException|ModelTimeoutException|429|503|504|529|ETIMEDOUT|ECONNRESET)/i.test(
    message
  );
}

const CandidateFlashcardsEnvelopeSchema = z.object({
  cards: z.array(
    z.object({
      subskillId: z.string(),
      cardType: CardTypeSchema,
      front: z.string().min(1),
      back: z.string().min(1),
      answerBasis: z
        .enum([
          "tutor_explained",
          "learner_correct",
          "corrected_from_learner",
          "model_knowledge",
        ])
        .optional()
        .catch(undefined),
      confidence: z.coerce
        .number()
        .min(0)
        .max(1)
        .optional()
        .catch(undefined),
    })
  ),
});

const KbPlanResultSchema = z.object({
  suggestions: z
    .array(
      z.object({
        subskillId: z.string().nullable().optional().transform((v) => v ?? null),
        entryType: KbEntryTypeSchema,
        subtype: KbEntrySubtypeSchema.nullable()
          .optional()
          .catch(null)
          .transform((v) => v ?? null),
        targetEntryId: z
          .string()
          .nullable()
          .optional()
          .transform((v) => v ?? null),
        proposedTitle: z.string().trim().min(1).max(200),
        rationale: z.string().trim().min(1).max(800),
      })
    )
    .default([]),
});

function buildKbWriteEnvelopeSchema(entryType: KbEntryType) {
  const bodySchema: z.ZodType<KbEntryBody, z.ZodTypeDef, unknown> =
    entryType === "task"
      ? KbTaskBodySchema
      : entryType === "concept"
        ? KbConceptBodySchema
        : entryType === "reference"
          ? KbReferenceBodySchema
          : KbGlossaryBodySchema;

  return z.object({
    title: z.string().trim().min(1).max(200),
    shortDescription: z.string().trim().min(1).max(500),
    appliesTo: z.array(z.string().trim().min(1).max(80)).default([]),
    confidence: z.coerce.number().min(0).max(1).default(0.85).catch(0.85),
    body: bodySchema,
    relatedLinks: z
      .array(
        z.object({
          slug: z.string().trim().min(1),
          relation: KbLinkRelationSchema.catch("see_also"),
        })
      )
      .default([]),
  });
}

const QuickAnswerResultSchema = z.object({
  answerMarkdown: z.string().min(1),
  suggestedTitle: z.string().min(1),
});

const PATCH_OPEN_TAG = "<skilling_patch>";
const PATCH_CLOSE_TAG = "</skilling_patch>";

const EXTERNAL_TOOL_SYNC_SUFFIX = [
  "",
  "### External State Sync Envelope",
  `When you need to call set_skill_map, record_subskill_check, log_misconception, or set_tutor_phase without native tool calls, emit one or more single-line blocks at the VERY START of your response formatted strictly as:`,
  `${PATCH_OPEN_TAG}{"tool":"<tool_name>","input":{...}}${PATCH_CLOSE_TAG}`,
  "Follow immediately with your learner-facing reply (no blank preamble before the tag).",
].join("\n");

export interface LLMServiceOptions {
  env?: NodeJS.ProcessEnv;
  ttfbTimeoutMs?: number;
  maxTurnDurationMs?: number;
  circuitFailureThreshold?: number;
  circuitOpenMs?: number;
}

async function* streamExternalSocraticTurn(
  config: ResolvedLLMConfig,
  input: SocraticTurnInput,
  signal: AbortSignal
): AsyncIterable<SocraticStreamEvent> {
  const adapter = PROVIDERS[config.provider];
  const systemPrompt = `${SOCRATIC_STATIC_SYSTEM_PROMPT}\n${EXTERNAL_TOOL_SYNC_SUFFIX}\n\n${buildDynamicSocraticContext(input)}`;
  const messages: Array<{ role: "user" | "assistant"; content: string }> = [
    ...input.history.filter(
      (m): m is { role: "user" | "assistant"; content: string } =>
        m.role === "user" || m.role === "assistant"
    ),
    { role: "user", content: input.userMessage },
  ];

  let knownSubskills = input.subskills.map((s) => ({
    id: s.id,
    title: s.title,
  }));
  let pending = "";
  let inPatchZone = true;
  let fullText = "";

  for await (const delta of adapter.streamText(config, {
    systemPrompt,
    messages,
    maxTokens: 1024,
    signal,
    task: "socratic",
  })) {
    if (!inPatchZone) {
      fullText += delta;
      yield { type: "text_delta", delta };
      continue;
    }

    pending += delta;
    while (inPatchZone) {
      const trimmedLeading = pending.replace(/^\s+/, "");
      if (!trimmedLeading) {
        pending = "";
        break;
      }
      if (trimmedLeading.startsWith(PATCH_OPEN_TAG)) {
        const closeIdx = trimmedLeading.indexOf(PATCH_CLOSE_TAG);
        if (closeIdx === -1) {
          pending = trimmedLeading;
          break;
        }
        const rawJson = trimmedLeading
          .slice(PATCH_OPEN_TAG.length, closeIdx)
          .trim();
        pending = trimmedLeading.slice(closeIdx + PATCH_CLOSE_TAG.length);
        try {
          const parsed = JSON.parse(rawJson) as {
            tool?: string;
            input?: unknown;
          };
          if (typeof parsed.tool === "string") {
            const validation = validateSocraticToolCall(
              parsed.tool,
              parsed.input,
              knownSubskills
            );
            if (validation.ok) {
              if (validation.knownSubskills) {
                knownSubskills = validation.knownSubskills;
              }
              yield validation.statePatch;
            }
          }
        } catch {
          // Ignore malformed patch tag and continue streaming prose cleanly
        }
        continue;
      }

      if (PATCH_OPEN_TAG.startsWith(trimmedLeading)) {
        pending = trimmedLeading;
        break;
      }

      // First non-tag prose reached; flush immediately and stream remainder directly
      inPatchZone = false;
      const prose = pending.replace(/^\s+/, "");
      pending = "";
      if (prose) {
        fullText += prose;
        yield { type: "text_delta", delta: prose };
      }
    }
  }

  if (pending.trim()) {
    fullText += pending;
    yield { type: "text_delta", delta: pending };
  }

  yield { type: "done", fullText };
}

function createAttemptSignal(
  callerSignal: AbortSignal | undefined,
  maxTurnDurationMs: number,
  ttfbSignal: AbortSignal
): AbortSignal {
  const signals: AbortSignal[] = [
    AbortSignal.timeout(maxTurnDurationMs),
    ttfbSignal,
  ];
  if (callerSignal) {
    signals.push(callerSignal);
  }
  return AbortSignal.any(signals);
}

export function createLLMService(
  resolveConfig: (
    task?: LLMTaskKind
  ) => ResolvedLLMConfig | Promise<ResolvedLLMConfig>,
  options: LLMServiceOptions = {}
): LLMService {
  const env = options.env ?? process.env;
  const ttfbTimeoutMs = options.ttfbTimeoutMs ?? DEFAULT_TTFB_TIMEOUT_MS;
  const maxTurnDurationMs =
    options.maxTurnDurationMs ?? DEFAULT_MAX_TURN_DURATION_MS;
  const circuitFailureThreshold =
    options.circuitFailureThreshold ?? DEFAULT_CIRCUIT_FAILURE_THRESHOLD;
  const circuitOpenMs = options.circuitOpenMs ?? DEFAULT_CIRCUIT_OPEN_MS;

  async function runAttemptStream(
    config: ResolvedLLMConfig,
    input: SocraticTurnInput
  ): Promise<AsyncGenerator<SocraticStreamEvent, void, unknown>> {
    const ttfbController = new AbortController();
    const attemptSignal = createAttemptSignal(
      input.signal,
      maxTurnDurationMs,
      ttfbController.signal
    );

    const source =
      config.provider === "bedrock"
        ? streamBedrockSocraticTurn(config, { ...input, signal: attemptSignal })
        : streamExternalSocraticTurn(config, input, attemptSignal);

    const iterator = source[Symbol.asyncIterator]();

    async function* guardedStream(): AsyncGenerator<
      SocraticStreamEvent,
      void,
      unknown
    > {
      let receivedFirst = false;
      let ttfbTimer: ReturnType<typeof setTimeout> | null = null;

      try {
        while (true) {
          let nextResult: IteratorResult<SocraticStreamEvent>;

          if (!receivedFirst) {
            let rejectTtfb: ((err: Error) => void) | null = null;
            const ttfbPromise = new Promise<never>((_, reject) => {
              rejectTtfb = reject;
            });
            ttfbTimer = setTimeout(() => {
              const timeoutErr = new TtfbTimeoutError(ttfbTimeoutMs);
              ttfbController.abort(timeoutErr);
              rejectTtfb?.(timeoutErr);
            }, ttfbTimeoutMs);

            try {
              nextResult = await Promise.race([iterator.next(), ttfbPromise]);
            } finally {
              if (ttfbTimer !== null) {
                clearTimeout(ttfbTimer);
                ttfbTimer = null;
              }
            }
          } else {
            nextResult = await iterator.next();
          }

          if (nextResult.done) {
            break;
          }

          const event = nextResult.value;
          if (event.type === "text_delta" || event.type === "state_patch") {
            receivedFirst = true;
          }
          yield event;
        }
      } finally {
        if (ttfbTimer !== null) {
          clearTimeout(ttfbTimer);
        }
        if (typeof iterator.return === "function") {
          await iterator.return(undefined).catch(() => undefined);
        }
      }
    }

    return guardedStream();
  }

  async function executeTaskJsonWithFailover<T>(params: {
    task: LLMTaskKind;
    systemPrompt: string;
    userContent: string;
    maxTokens: number;
    schema: z.ZodType<T>;
    configOverride?: ResolvedLLMConfig;
    callerSignal?: AbortSignal;
  }): Promise<T> {
    await assertSpendCircuitClosed(env);

    const primaryConfig =
      params.configOverride ?? (await resolveConfig(params.task));
    const circuitTripped =
      !params.configOverride &&
      Boolean(primaryConfig.fallbackConfig) &&
      isModelCircuitOpen(primaryConfig);
    const firstConfig =
      circuitTripped && primaryConfig.fallbackConfig
        ? primaryConfig.fallbackConfig
        : primaryConfig;
    const fallbackConfig =
      !circuitTripped && !params.configOverride
        ? primaryConfig.fallbackConfig
        : undefined;

    const signal = params.callerSignal
      ? AbortSignal.any([
          params.callerSignal,
          AbortSignal.timeout(maxTurnDurationMs),
        ])
      : AbortSignal.timeout(maxTurnDurationMs);

    const run = async (cfg: ResolvedLLMConfig): Promise<T> => {
      const adapter = PROVIDERS[cfg.provider];
      const parsed = await adapter.generateJson(
        cfg,
        {
          systemPrompt: params.systemPrompt,
          messages: [{ role: "user", content: params.userContent }],
          maxTokens: params.maxTokens,
          signal,
          task: params.task,
        },
        params.schema
      );
      recordModelSuccess(cfg);
      return parsed;
    };

    try {
      return await run(firstConfig);
    } catch (err) {
      if (params.callerSignal?.aborted || !isTransientFailoverError(err)) {
        throw err;
      }
      recordModelTransientFailure(
        firstConfig,
        circuitFailureThreshold,
        circuitOpenMs
      );
      if (!fallbackConfig) throw err;
      return await run(fallbackConfig);
    }
  }

  return {
    async *streamSocraticTurn(
      input: SocraticTurnInput
    ): AsyncIterable<SocraticStreamEvent> {
      await assertSpendCircuitClosed(env);

      const primaryConfig = input.configOverride ?? (await resolveConfig("socratic"));
      const circuitTripped =
        !input.configOverride &&
        Boolean(primaryConfig.fallbackConfig) &&
        isModelCircuitOpen(primaryConfig);

      const firstConfig =
        circuitTripped && primaryConfig.fallbackConfig
          ? primaryConfig.fallbackConfig
          : primaryConfig;
      const fallbackConfig =
        !circuitTripped && !input.configOverride
          ? primaryConfig.fallbackConfig
          : undefined;

      let emittedAnyEvent = false;
      try {
        const stream = await runAttemptStream(firstConfig, input);
        for await (const event of stream) {
          if (event.type === "text_delta" || event.type === "state_patch") {
            emittedAnyEvent = true;
          }
          yield event;
        }
        recordModelSuccess(firstConfig);
        return;
      } catch (err) {
        if (
          input.signal?.aborted ||
          !isTransientFailoverError(err)
        ) {
          throw err;
        }

        recordModelTransientFailure(
          firstConfig,
          circuitFailureThreshold,
          circuitOpenMs
        );

        // Zero-byte-emitted SSE failover gate: never switch models once any chunk/patch left the server.
        if (emittedAnyEvent || !fallbackConfig) {
          throw err;
        }
      }

      const fallbackStream = await runAttemptStream(fallbackConfig!, input);
      for await (const event of fallbackStream) {
        yield event;
      }
      recordModelSuccess(fallbackConfig!);
    },

    async extractFlashcardsFromSession(
      input: FlashcardExtractionInput
    ): Promise<CandidateFlashcard[]> {
      await assertSpendCircuitClosed(env);

      const primaryConfig =
        input.configOverride ?? (await resolveConfig("extraction"));
      const circuitTripped =
        !input.configOverride &&
        Boolean(primaryConfig.fallbackConfig) &&
        isModelCircuitOpen(primaryConfig);
      const firstConfig =
        circuitTripped && primaryConfig.fallbackConfig
          ? primaryConfig.fallbackConfig
          : primaryConfig;
      const fallbackConfig =
        !circuitTripped && !input.configOverride
          ? primaryConfig.fallbackConfig
          : undefined;

      const systemPrompt = buildExtractionSystemPrompt(input.topicTitle);
      const userPayload = buildExtractionUserPayload(input);

      const signal = input.signal
        ? AbortSignal.any([
            input.signal,
            AbortSignal.timeout(maxTurnDurationMs),
          ])
        : AbortSignal.timeout(maxTurnDurationMs);

      const execute = async (cfg: ResolvedLLMConfig) => {
        const adapter = PROVIDERS[cfg.provider];
        const res = await adapter.generateJson(
          cfg,
          {
            systemPrompt,
            messages: [{ role: "user", content: userPayload }],
            maxTokens: 4096,
            signal,
            task: "extraction",
          },
          CandidateFlashcardsEnvelopeSchema
        );
        recordModelSuccess(cfg);
        return filterExtractedCards(
          // generateJson infers T from the schema's input side, where the
          // .catch() fields are `unknown`; the parsed output is typed here.
          res.cards as z.output<typeof CandidateFlashcardsEnvelopeSchema>["cards"],
          input.transcript,
          input.existingFronts
        );
      };

      try {
        return await execute(firstConfig);
      } catch (err) {
        if (input.signal?.aborted || !isTransientFailoverError(err)) {
          throw err;
        }
        recordModelTransientFailure(
          firstConfig,
          circuitFailureThreshold,
          circuitOpenMs
        );
        if (!fallbackConfig) throw err;
        return await execute(fallbackConfig);
      }
    },

    async planKbEntries(input: KbPlanInput): Promise<KbPlanResult> {
      return executeTaskJsonWithFailover({
        task: "synthesis",
        systemPrompt: buildKbPlanSystemPrompt(input.topicTitle),
        userContent: buildKbPlanUserPayload(input),
        maxTokens: 2048,
        schema: KbPlanResultSchema as z.ZodType<KbPlanResult>,
        configOverride: input.configOverride,
        callerSignal: input.signal,
      });
    },

    async generateKbEntry(
      input: KbGenerateEntryInput
    ): Promise<KbGeneratedEntryResult> {
      return executeTaskJsonWithFailover({
        task: "synthesis",
        systemPrompt: buildKbWriteSystemPrompt(input.entryType, input.subtype),
        userContent: buildKbWriteUserPayload(input),
        maxTokens: 4096,
        schema: buildKbWriteEnvelopeSchema(
          input.entryType
        ) as z.ZodType<KbGeneratedEntryResult>,
        configOverride: input.configOverride,
        callerSignal: input.signal,
      });
    },

    async answerQuickQuestion(
      input: QuickAnswerInput
    ): Promise<QuickAnswerResult> {
      await assertSpendCircuitClosed(env);

      const primaryConfig =
        input.configOverride ?? (await resolveConfig("socratic"));
      const circuitTripped =
        !input.configOverride &&
        Boolean(primaryConfig.fallbackConfig) &&
        isModelCircuitOpen(primaryConfig);
      const firstConfig =
        circuitTripped && primaryConfig.fallbackConfig
          ? primaryConfig.fallbackConfig
          : primaryConfig;
      const fallbackConfig =
        !circuitTripped && !input.configOverride
          ? primaryConfig.fallbackConfig
          : undefined;

      const systemPrompt = [
        "The user asked a concise one-off technical/learning question (not a Socratic course yet).",
        "Give a crisp, accurate Markdown answer and suggest a concise Socratic course title (2-6 words) if they later want to turn it into a guided topic.",
        'Return JSON: {"answerMarkdown":"...","suggestedTitle":"..."}',
      ].join("\n");

      const signal = input.signal
        ? AbortSignal.any([
            input.signal,
            AbortSignal.timeout(maxTurnDurationMs),
          ])
        : AbortSignal.timeout(maxTurnDurationMs);

      const execute = async (cfg: ResolvedLLMConfig) => {
        const adapter = PROVIDERS[cfg.provider];
        const res = await adapter.generateJson(
          cfg,
          {
            systemPrompt,
            messages: [{ role: "user", content: input.prompt }],
            maxTokens: 1536,
            signal,
            task: "socratic",
          },
          QuickAnswerResultSchema
        );
        recordModelSuccess(cfg);
        return res;
      };

      try {
        return await execute(firstConfig);
      } catch (err) {
        if (input.signal?.aborted || !isTransientFailoverError(err)) {
          throw err;
        }
        recordModelTransientFailure(
          firstConfig,
          circuitFailureThreshold,
          circuitOpenMs
        );
        if (!fallbackConfig) throw err;
        return await execute(fallbackConfig);
      }
    },

    async testConnection(config: ResolvedLLMConfig): Promise<TestLLMResult> {
      await assertSpendCircuitClosed(env);

      if (!isProviderConfigured(config)) {
        return {
          ok: false,
          provider: config.provider,
          model: config.model,
          latencyMs: 0,
          message:
            config.cloudMode
              ? `Missing SSM credential for ${config.provider}. Configure /skilling/prod/providers/${config.provider === "openai_compatible" ? "openai" : config.provider}/api-key or switch to Amazon Bedrock.`
              : `Missing API key for ${config.provider}. Add an API key or use a local endpoint (e.g. http://localhost:11434/v1).`,
        };
      }

      const adapter = PROVIDERS[config.provider];
      const started = Date.now();
      try {
        const res = await adapter.ping(config);
        return {
          ok: true,
          provider: config.provider,
          model: res.model,
          latencyMs: Date.now() - started,
          message: `Connected to ${config.provider} (${res.model})`,
        };
      } catch (err) {
        if (err instanceof HttpError) {
          throw err;
        }
        return {
          ok: false,
          provider: config.provider,
          model: config.model,
          latencyMs: Date.now() - started,
          message: formatProviderError(err),
        };
      }
    },
  };
}
