import {
  BedrockRuntimeClient,
  ConverseCommand,
  ConverseStreamCommand,
  type ContentBlock,
  type ConverseCommandOutput,
  type ConverseStreamCommandOutput,
  type Message,
  type SystemContentBlock,
  type ToolResultBlock,
  type ToolUseBlock,
} from "@aws-sdk/client-bedrock-runtime";
import { NodeHttpHandler } from "@smithy/node-http-handler";
import type { z } from "zod";
import {
  DEFAULT_BEDROCK_EXTRACTION_MODEL,
  DEFAULT_MODELS_BY_PROVIDER,
} from "../../../shared/contracts.js";
import { recordLlmUsage } from "../../observability/logger.js";
import { parseAndValidateJson } from "../jsonUtils.js";
import {
  buildDynamicSocraticContext,
  SOCRATIC_BEDROCK_TOOLS,
  SOCRATIC_STATIC_SYSTEM_PROMPT,
  validateSocraticToolCall,
} from "../socraticPrompt.js";
import type {
  LLMTaskKind,
  LlmTokenUsage,
  ProviderAdapter,
  ProviderPromptRequest,
  ResolvedLLMConfig,
  SocraticStreamEvent,
  SocraticTurnInput,
} from "../types.js";

export interface BedrockClientLike {
  send(
    command: ConverseCommand | ConverseStreamCommand,
    options?: { abortSignal?: AbortSignal }
  ): Promise<ConverseCommandOutput | ConverseStreamCommandOutput>;
}

let defaultBedrockClient: BedrockRuntimeClient | null = null;
let overrideBedrockClient: BedrockClientLike | null = null;

// Memoizes models that reject serviceTier: { type: "flex" } with ValidationException
const flexUnsupportedModels = new Set<string>();
// Memoizes models that reject any serviceTier (including { type: "default" })
const serviceTierUnsupportedModels = new Set<string>();
// Memoizes models/profiles that reject cachePoint blocks
const cacheUnsupportedModels = new Set<string>();
// Memoizes models/profiles that reject inferenceConfig.temperature
const temperatureUnsupportedModels = new Set<string>();

function resolveAwsRegion(): string {
  return (
    process.env.AWS_REGION?.trim() ??
    process.env.AWS_DEFAULT_REGION?.trim() ??
    "us-east-1"
  );
}

function getBedrockClient(): BedrockClientLike {
  if (overrideBedrockClient) {
    return overrideBedrockClient;
  }
  if (!defaultBedrockClient) {
    defaultBedrockClient = new BedrockRuntimeClient({
      region: resolveAwsRegion(),
      maxAttempts: 5,
      retryMode: "adaptive",
      requestHandler: new NodeHttpHandler({
        httpsAgent: { keepAlive: true },
      }),
    });
  }
  return defaultBedrockClient;
}

export function setBedrockClientForTests(client: BedrockClientLike | null): void {
  overrideBedrockClient = client;
}

export function resetBedrockStateForTests(): void {
  overrideBedrockClient = null;
  flexUnsupportedModels.clear();
  serviceTierUnsupportedModels.clear();
  cacheUnsupportedModels.clear();
  temperatureUnsupportedModels.clear();
}

export function resolveBedrockModelId(
  config: ResolvedLLMConfig,
  task?: LLMTaskKind,
  env: NodeJS.ProcessEnv = process.env
): string {
  const socraticTarget =
    env.BEDROCK_PROFILE_SOCRATIC_TARGET_MODEL?.trim() ||
    DEFAULT_MODELS_BY_PROVIDER.bedrock;
  if (
    task === "socratic" &&
    config.bedrockProfileArns?.socratic &&
    (!config.model || config.model === socraticTarget)
  ) {
    return config.bedrockProfileArns.socratic;
  }
  const synthesisTarget =
    env.BEDROCK_PROFILE_SYNTHESIS_TARGET_MODEL?.trim() || socraticTarget;
  if (
    task === "synthesis" &&
    config.bedrockProfileArns?.synthesis &&
    (!config.model || config.model === synthesisTarget)
  ) {
    return config.bedrockProfileArns.synthesis;
  }
  const extractionTarget =
    env.BEDROCK_PROFILE_EXTRACTION_TARGET_MODEL?.trim() ||
    DEFAULT_BEDROCK_EXTRACTION_MODEL;
  if (
    task === "extraction" &&
    config.bedrockProfileArns?.extraction &&
    (!config.model || config.model === extractionTarget)
  ) {
    return config.bedrockProfileArns.extraction;
  }
  return config.model;
}

function resolveEffectiveBedrockModelId(
  modelId: string,
  task?: LLMTaskKind,
  env: NodeJS.ProcessEnv = process.env
): string {
  if (!modelId.includes("application-inference-profile")) {
    return modelId;
  }
  if (task === "extraction" && env.BEDROCK_PROFILE_EXTRACTION_TARGET_MODEL?.trim()) {
    return env.BEDROCK_PROFILE_EXTRACTION_TARGET_MODEL.trim();
  }
  if (task === "synthesis") {
    const synthesisTarget =
      env.BEDROCK_PROFILE_SYNTHESIS_TARGET_MODEL?.trim() ||
      env.BEDROCK_PROFILE_SOCRATIC_TARGET_MODEL?.trim();
    if (synthesisTarget) return synthesisTarget;
  }
  if (env.BEDROCK_PROFILE_SOCRATIC_TARGET_MODEL?.trim()) {
    return env.BEDROCK_PROFILE_SOCRATIC_TARGET_MODEL.trim();
  }
  return modelId;
}

function isBedrockErgoModel(
  modelId: string,
  task?: LLMTaskKind,
  env: NodeJS.ProcessEnv = process.env
): boolean {
  return resolveEffectiveBedrockModelId(modelId, task, env)
    .toLowerCase()
    .includes("amazon.ergo");
}

export function supportsBedrockTemperature(
  modelId: string,
  task?: LLMTaskKind,
  env: NodeJS.ProcessEnv = process.env
): boolean {
  if (temperatureUnsupportedModels.has(modelId)) {
    return false;
  }
  return !isBedrockErgoModel(modelId, task, env);
}

export function supportsBedrockServiceTier(
  modelId: string,
  task?: LLMTaskKind,
  env: NodeJS.ProcessEnv = process.env
): boolean {
  if (serviceTierUnsupportedModels.has(modelId)) {
    return false;
  }
  return !isBedrockErgoModel(modelId, task, env);
}

export type CacheMode = "1h" | "5m" | "none";

export function resolveBedrockCacheMode(
  modelId: string,
  env: NodeJS.ProcessEnv = process.env
): CacheMode {
  if (cacheUnsupportedModels.has(modelId)) {
    return "none";
  }

  const effectiveId =
    modelId.includes("application-inference-profile") &&
    env.BEDROCK_PROFILE_SOCRATIC_TARGET_MODEL?.trim()
      ? env.BEDROCK_PROFILE_SOCRATIC_TARGET_MODEL.trim()
      : modelId;

  const lower = effectiveId.toLowerCase();

  // Haiku 4.5 & Opus 4.5/4.6 require >= 4,096 tokens for caching; skip when below floor.
  if (
    lower.includes("claude-haiku-4") ||
    lower.includes("claude-opus-4")
  ) {
    return "none";
  }

  // Claude Sonnet 4.5/4.6 (2,048-token floor): 1h prompt caching.
  if (
    lower.includes("claude-sonnet-4-5") ||
    lower.includes("claude-sonnet-4-6") ||
    lower.includes("claude-sonnet-4")
  ) {
    return "1h";
  }

  // Amazon Nova & Amazon Ergo models support 5m cachePoint (omit ttl).
  if (lower.includes("amazon.nova") || lower.includes("amazon.ergo")) {
    return "5m";
  }

  // Unmapped application inference profile ARN: default to 1h (with ValidationException fallback).
  if (lower.includes("application-inference-profile")) {
    return "1h";
  }

  return "none";
}

function buildCachePointBlock(mode: CacheMode): SystemContentBlock | null {
  if (mode === "1h") {
    return { cachePoint: { type: "default", ttl: "1h" } };
  }
  if (mode === "5m") {
    return { cachePoint: { type: "default" } };
  }
  return null;
}

function toBedrockMessages(
  messages: Array<{ role: "user" | "assistant"; content: string }>
): Message[] {
  const normalized: Message[] = [];

  for (const msg of messages) {
    const text = msg.content.trim();
    if (!text) continue;
    const prev = normalized[normalized.length - 1];
    if (prev && prev.role === msg.role && prev.content) {
      prev.content.push({ text });
    } else {
      normalized.push({
        role: msg.role,
        content: [{ text }],
      });
    }
  }

  // Bedrock Converse requires the first message to be from the user.
  while (normalized[0] && normalized[0].role !== "user") {
    normalized.shift();
  }

  return normalized;
}

function extractValidationMessage(err: unknown): string | null {
  if (!err || typeof err !== "object") return null;
  const record = err as {
    name?: unknown;
    __type?: unknown;
    $metadata?: { httpStatusCode?: unknown };
    message?: unknown;
  };
  const name =
    typeof record.name === "string"
      ? record.name
      : err instanceof Error
        ? err.name
        : "";
  const rawType = typeof record.__type === "string" ? record.__type : "";
  const statusCode =
    typeof record.$metadata?.httpStatusCode === "number"
      ? record.$metadata.httpStatusCode
      : undefined;

  if (
    name === "ValidationException" ||
    rawType.includes("ValidationException") ||
    statusCode === 400
  ) {
    return typeof record.message === "string"
      ? record.message
      : err instanceof Error
        ? err.message
        : String(err);
  }
  return null;
}

function isServiceTierValidationError(err: unknown): boolean {
  const message = extractValidationMessage(err);
  if (!message) return false;
  return /(?:service[\s_-]*tier|\bflex\b)/i.test(message);
}

function isCachePointValidationError(err: unknown): boolean {
  const message = extractValidationMessage(err);
  if (!message) return false;
  return /(?:cache[\s_-]*point|prompt\s+cach(?:e|ing)|ttl|minimum.*token)/i.test(
    message
  );
}

function isTemperatureValidationError(err: unknown): boolean {
  const message = extractValidationMessage(err);
  if (!message) return false;
  return /\btemperature\b/i.test(message);
}

function createNamedBedrockError(name: string, message: string): Error {
  const err = new Error(message);
  err.name = name;
  return err;
}

type StreamEventChunk = NonNullable<
  Awaited<ConverseStreamCommandOutput["stream"]>
> extends AsyncIterable<infer E>
  ? E
  : never;

function throwIfStreamErrorEvent(event: StreamEventChunk): void {
  if (event.internalServerException) {
    throw createNamedBedrockError(
      "InternalServerException",
      event.internalServerException.message ?? "Bedrock internal error"
    );
  }
  if (event.modelStreamErrorException) {
    throw createNamedBedrockError(
      "ModelStreamErrorException",
      event.modelStreamErrorException.message ?? "Bedrock stream error"
    );
  }
  if (event.throttlingException) {
    throw createNamedBedrockError(
      "ThrottlingException",
      event.throttlingException.message ?? "Bedrock throttled"
    );
  }
  if (event.serviceUnavailableException) {
    throw createNamedBedrockError(
      "ServiceUnavailableException",
      event.serviceUnavailableException.message ?? "Bedrock unavailable"
    );
  }
  if (event.validationException) {
    throw createNamedBedrockError(
      "ValidationException",
      event.validationException.message ?? "Bedrock validation error"
    );
  }
}

async function sendWithBedrockFallbacks<T>(
  modelId: string,
  options: {
    allowFlex: boolean;
    allowServiceTier: boolean;
    includeTemperature: boolean;
  },
  sendAttempt: (attempt: {
    tier: "flex" | "default" | undefined;
    includeTemperature: boolean;
  }) => Promise<T>
): Promise<T> {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const tier: "flex" | "default" | undefined =
      !options.allowServiceTier || serviceTierUnsupportedModels.has(modelId)
        ? undefined
        : flexUnsupportedModels.has(modelId) || !options.allowFlex
          ? "default"
          : "flex";
    const includeTemperature =
      options.includeTemperature && !temperatureUnsupportedModels.has(modelId);

    try {
      return await sendAttempt({ tier, includeTemperature });
    } catch (err) {
      if (includeTemperature && isTemperatureValidationError(err)) {
        temperatureUnsupportedModels.add(modelId);
        continue;
      }
      if (tier !== undefined && isServiceTierValidationError(err)) {
        if (tier === "flex") {
          flexUnsupportedModels.add(modelId);
        } else {
          flexUnsupportedModels.add(modelId);
          serviceTierUnsupportedModels.add(modelId);
        }
        continue;
      }
      throw err;
    }
  }
  throw new Error("Unreachable Bedrock fallback state");
}

function mergeUsage(
  target: LlmTokenUsage,
  incoming?: {
    inputTokens?: number;
    outputTokens?: number;
    cacheReadInputTokens?: number;
    cacheWriteInputTokens?: number;
  }
): void {
  if (!incoming) return;
  if (incoming.inputTokens !== undefined) {
    target.inputTokens = (target.inputTokens ?? 0) + incoming.inputTokens;
  }
  if (incoming.outputTokens !== undefined) {
    target.outputTokens = (target.outputTokens ?? 0) + incoming.outputTokens;
  }
  if (incoming.cacheReadInputTokens !== undefined) {
    target.cacheReadInputTokens =
      (target.cacheReadInputTokens ?? 0) + incoming.cacheReadInputTokens;
  }
  if (incoming.cacheWriteInputTokens !== undefined) {
    target.cacheWriteInputTokens =
      (target.cacheWriteInputTokens ?? 0) + incoming.cacheWriteInputTokens;
  }
}

export async function* streamBedrockSocraticTurn(
  config: ResolvedLLMConfig,
  input: SocraticTurnInput
): AsyncIterable<SocraticStreamEvent> {
  const client = getBedrockClient();
  const modelId = resolveBedrockModelId(config, "socratic");
  const dynamicContext = buildDynamicSocraticContext(input);

  const historyMessages = toBedrockMessages([
    ...input.history.filter(
      (m): m is { role: "user" | "assistant"; content: string } =>
        m.role === "user" || m.role === "assistant"
    ),
    { role: "user", content: input.userMessage },
  ]);

  let knownSubskills = input.subskills.map((s) => ({
    id: s.id,
    title: s.title,
  }));

  const maxToolRounds = 3;
  const totalUsage: LlmTokenUsage = {};
  let fullText = "";
  let conversationMessages: Message[] = [...historyMessages];

  for (let round = 1; round <= maxToolRounds; round += 1) {
    let response: ConverseStreamCommandOutput | undefined;
    for (let sendAttempt = 0; sendAttempt < 3; sendAttempt += 1) {
      const cacheMode = resolveBedrockCacheMode(modelId);
      const cachePoint = buildCachePointBlock(cacheMode);
      const isErgo = isBedrockErgoModel(modelId, "socratic");
      const useDefaultTier = supportsBedrockServiceTier(modelId, "socratic");
      const systemBlocks: SystemContentBlock[] = [
        { text: SOCRATIC_STATIC_SYSTEM_PROMPT },
        ...(cachePoint ? [cachePoint] : []),
        { text: dynamicContext },
      ];

      try {
        response = (await client.send(
          new ConverseStreamCommand({
            modelId,
            system: systemBlocks,
            messages: conversationMessages,
            toolConfig: { tools: SOCRATIC_BEDROCK_TOOLS },
            inferenceConfig: { maxTokens: isErgo ? 4096 : 1024 },
            ...(useDefaultTier ? { serviceTier: { type: "default" } } : {}),
          }),
          { abortSignal: input.signal }
        )) as ConverseStreamCommandOutput;
        break;
      } catch (err) {
        if (cachePoint && isCachePointValidationError(err)) {
          cacheUnsupportedModels.add(modelId);
          continue;
        }
        if (useDefaultTier && isServiceTierValidationError(err)) {
          flexUnsupportedModels.add(modelId);
          serviceTierUnsupportedModels.add(modelId);
          continue;
        }
        throw err;
      }
    }

    if (!response?.stream) {
      break;
    }

    const activeToolBlocks = new Map<
      number,
      { toolUseId: string; name: string; inputJson: string }
    >();
    const activeTextBlocks = new Map<number, string>();
    const orderedBlocks = new Map<number, ContentBlock>();
    const roundToolResults: ToolResultBlock[] = [];
    let roundText = "";
    let stopReason = "end_turn";

    for await (const event of response.stream) {
      throwIfStreamErrorEvent(event);

      if (event.contentBlockStart?.start?.toolUse) {
        const idx = event.contentBlockStart.contentBlockIndex ?? 0;
        const startTool = event.contentBlockStart.start.toolUse;
        activeToolBlocks.set(idx, {
          toolUseId: startTool.toolUseId ?? `tool-${round}-${idx}`,
          name: startTool.name ?? "",
          inputJson: "",
        });
      } else if (event.contentBlockDelta?.delta) {
        const idx = event.contentBlockDelta.contentBlockIndex ?? 0;
        const delta = event.contentBlockDelta.delta;
        if (delta.text) {
          const needsSeparator =
            round > 1 &&
            roundText === "" &&
            fullText.length > 0 &&
            !/\s$/.test(fullText) &&
            !/^\s/.test(delta.text);
          const emittedDelta = needsSeparator ? `\n\n${delta.text}` : delta.text;
          roundText += delta.text;
          activeTextBlocks.set(
            idx,
            (activeTextBlocks.get(idx) ?? "") + delta.text
          );
          fullText += emittedDelta;
          yield { type: "text_delta", delta: emittedDelta };
        } else if (delta.toolUse?.input !== undefined) {
          const block = activeToolBlocks.get(idx);
          if (block) {
            block.inputJson += delta.toolUse.input;
          }
        }
      } else if (event.contentBlockStop) {
        const idx = event.contentBlockStop.contentBlockIndex ?? 0;
        if (activeTextBlocks.has(idx)) {
          const blockText = activeTextBlocks.get(idx) ?? "";
          activeTextBlocks.delete(idx);
          if (blockText.trim().length > 0) {
            orderedBlocks.set(idx, { text: blockText });
          }
        }
        const block = activeToolBlocks.get(idx);
        if (block) {
          activeToolBlocks.delete(idx);
          let parsedInput: unknown;
          let parseFailed = false;
          try {
            parsedInput = JSON.parse(block.inputJson.trim() || "{}");
          } catch {
            parseFailed = true;
          }

          const toolUseBlock: ToolUseBlock = {
            toolUseId: block.toolUseId,
            name: block.name,
            input:
              !parseFailed &&
              parsedInput !== null &&
              typeof parsedInput === "object"
                ? (parsedInput as ToolUseBlock["input"])
                : {},
          };
          orderedBlocks.set(idx, { toolUse: toolUseBlock });

          if (parseFailed) {
            roundToolResults.push({
              toolUseId: block.toolUseId,
              status: "error",
              content: [{ text: "Malformed tool JSON input." }],
            });
          } else {
            const validation = validateSocraticToolCall(
              block.name,
              parsedInput,
              knownSubskills
            );
            if (validation.ok) {
              if (validation.knownSubskills) {
                knownSubskills = validation.knownSubskills;
              }
              yield validation.statePatch;
              roundToolResults.push({
                toolUseId: block.toolUseId,
                status: "success",
                content: [
                  {
                    text: JSON.stringify(
                      validation.knownSubskills
                        ? { ok: true, subskills: validation.knownSubskills }
                        : { ok: true }
                    ),
                  },
                ],
              });
            } else {
              roundToolResults.push({
                toolUseId: block.toolUseId,
                status: "error",
                content: [{ text: validation.error }],
              });
            }
          }
        }
      } else if (event.messageStop?.stopReason) {
        stopReason = event.messageStop.stopReason;
      } else if (event.metadata?.usage) {
        mergeUsage(totalUsage, event.metadata.usage);
      }
    }

    for (const [idx, blockText] of activeTextBlocks) {
      if (blockText.trim().length > 0) {
        orderedBlocks.set(idx, { text: blockText });
      }
    }
    const assistantContentBlocks = [...orderedBlocks.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([, block]) => block);

    if (
      stopReason === "tool_use" &&
      roundToolResults.length > 0 &&
      assistantContentBlocks.length > 0 &&
      round < maxToolRounds
    ) {
      conversationMessages = [
        ...conversationMessages,
        { role: "assistant", content: assistantContentBlocks },
        {
          role: "user",
          content: roundToolResults.map((toolResult) => ({ toolResult })),
        },
      ];
      continue;
    }

    break;
  }

  recordLlmUsage({
    provider: "bedrock",
    model: modelId,
    inputTokens: totalUsage.inputTokens,
    outputTokens: totalUsage.outputTokens,
    cacheReadInputTokens: totalUsage.cacheReadInputTokens,
    cacheWriteInputTokens: totalUsage.cacheWriteInputTokens,
  });

  yield { type: "done", fullText, usage: totalUsage };
}

export const bedrockProvider: ProviderAdapter = {
  async *streamText(config: ResolvedLLMConfig, request: ProviderPromptRequest) {
    const client = getBedrockClient();
    const task = request.task ?? "socratic";
    const modelId = resolveBedrockModelId(config, task);
    const isErgo = isBedrockErgoModel(modelId, task);
    const response = (await sendWithBedrockFallbacks(
      modelId,
      {
        allowFlex: false,
        allowServiceTier: supportsBedrockServiceTier(modelId, task),
        includeTemperature:
          request.temperature !== undefined &&
          supportsBedrockTemperature(modelId, task),
      },
      ({ tier, includeTemperature }) =>
        client.send(
          new ConverseStreamCommand({
            modelId,
            system: [{ text: request.systemPrompt }],
            messages: toBedrockMessages(request.messages),
            inferenceConfig: {
              maxTokens: request.maxTokens ?? (isErgo ? 4096 : 1024),
              ...(includeTemperature ? { temperature: request.temperature } : {}),
            },
            ...(tier ? { serviceTier: { type: tier } } : {}),
          }),
          { abortSignal: request.signal }
        )
    )) as ConverseStreamCommandOutput;

    if (!response.stream) return;

    for await (const event of response.stream) {
      throwIfStreamErrorEvent(event);
      if (event.contentBlockDelta?.delta?.text) {
        yield event.contentBlockDelta.delta.text;
      }
      if (event.metadata?.usage) {
        recordLlmUsage({
          provider: "bedrock",
          model: modelId,
          inputTokens: event.metadata.usage.inputTokens,
          outputTokens: event.metadata.usage.outputTokens,
          cacheReadInputTokens: event.metadata.usage.cacheReadInputTokens,
          cacheWriteInputTokens: event.metadata.usage.cacheWriteInputTokens,
        });
      }
    }
  },

  async generateJson<T>(
    config: ResolvedLLMConfig,
    request: ProviderPromptRequest,
    schema: z.ZodType<T, z.ZodTypeDef, unknown>
  ): Promise<T> {
    const client = getBedrockClient();
    const task = request.task ?? "extraction";
    const modelId = resolveBedrockModelId(config, task);
    const isErgo = isBedrockErgoModel(modelId, task);
    const baseMaxTokens =
      request.maxTokens ?? (request.task === "synthesis" ? 4096 : 2048);
    const maxTokens = isErgo
      ? Math.max(baseMaxTokens, 8192)
      : baseMaxTokens;

    const buildCommand = (
      tier: "flex" | "default" | undefined,
      includeTemperature: boolean
    ) =>
      new ConverseCommand({
        modelId,
        system: [
          {
            text: `${request.systemPrompt}\nReturn ONLY valid JSON with no markdown fences or surrounding prose.`,
          },
        ],
        // Never use assistant message prefill ({ text: "{" }) — Claude 4.6 rejects it with HTTP 400.
        messages: toBedrockMessages(request.messages),
        inferenceConfig: {
          maxTokens,
          ...(includeTemperature
            ? { temperature: request.temperature ?? 0.2 }
            : {}),
        },
        ...(tier ? { serviceTier: { type: tier } } : {}),
      });

    const response = (await sendWithBedrockFallbacks(
      modelId,
      {
        allowFlex: true,
        allowServiceTier: supportsBedrockServiceTier(modelId, task),
        includeTemperature: supportsBedrockTemperature(modelId, task),
      },
      ({ tier, includeTemperature }) =>
        client.send(buildCommand(tier, includeTemperature), {
          abortSignal: request.signal,
        })
    )) as ConverseCommandOutput;

    if (response.usage) {
      recordLlmUsage({
        provider: "bedrock",
        model: modelId,
        inputTokens: response.usage.inputTokens,
        outputTokens: response.usage.outputTokens,
        cacheReadInputTokens: response.usage.cacheReadInputTokens,
        cacheWriteInputTokens: response.usage.cacheWriteInputTokens,
      });
    }

    const contentBlocks = response.output?.message?.content ?? [];
    const text = contentBlocks
      .map((block) => block.text ?? "")
      .join("");

    return parseAndValidateJson(text, schema);
  },

  async ping(config: ResolvedLLMConfig): Promise<{ model: string }> {
    const client = getBedrockClient();
    const modelId = resolveBedrockModelId(config, "ping");
    const isErgo = isBedrockErgoModel(modelId, "ping");
    await sendWithBedrockFallbacks(
      modelId,
      {
        allowFlex: false,
        allowServiceTier: supportsBedrockServiceTier(modelId, "ping"),
        includeTemperature: supportsBedrockTemperature(modelId, "ping"),
      },
      ({ tier, includeTemperature }) =>
        client.send(
          new ConverseCommand({
            modelId,
            messages: [{ role: "user", content: [{ text: "Reply with OK." }] }],
            inferenceConfig: {
              maxTokens: isErgo ? 2048 : 8,
              ...(includeTemperature ? { temperature: 0 } : {}),
            },
            ...(tier ? { serviceTier: { type: tier } } : {}),
          }),
          { abortSignal: AbortSignal.timeout(15_000) }
        )
    );
    return { model: modelId };
  },
};
