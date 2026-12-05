import { EventEmitter } from "node:events";
import type { AddressInfo } from "node:net";
import { gzipSync } from "node:zlib";
import {
  ConverseCommand,
  ConverseStreamCommand,
} from "@aws-sdk/client-bedrock-runtime";
import { build as esbuild } from "esbuild";
import { afterEach, describe, expect, it } from "vitest";
import * as z from "zod";
import { createAppHandler, createAppServer } from "../src/server/app.js";
import { clearJwtVerifierCacheForTests } from "../src/server/auth/jwtVerifier.js";
import { createRateLimiter } from "../src/server/auth/rateLimiter.js";
import { openDatabase } from "../src/server/db/connection.js";
import { openSqliteDataStore } from "../src/server/db/sqliteDataStore.js";
import type { DataStore } from "../src/server/db/types.js";
import { HttpError } from "../src/server/httpUtils.js";
import {
  createLambdaStreamHandler,
  type LambdaResponseStream,
} from "../src/server/lambda.js";
import {
  extractJsonString,
  parseAndValidateJson,
} from "../src/server/llm/jsonUtils.js";
import {
  createLLMService,
  resetLlmCircuitBreakersForTests,
} from "../src/server/llm/llmService.js";
import {
  resetModelCatalogCacheForTests,
  setModelCatalogTransportForTests,
} from "../src/server/llm/modelCatalog.js";
import {
  bedrockProvider,
  resetBedrockStateForTests,
  resolveBedrockCacheMode,
  setBedrockClientForTests,
  streamBedrockSocraticTurn,
  supportsBedrockServiceTier,
  supportsBedrockTemperature,
} from "../src/server/llm/providers/bedrockProvider.js";
import { openaiCompatibleProvider } from "../src/server/llm/providers/openaiCompatibleProvider.js";
import {
  estimateSocraticStaticPrefixTokens,
  SOCRATIC_STATIC_SYSTEM_PROMPT,
  validateSocraticToolCall,
} from "../src/server/llm/socraticPrompt.js";
import type { LLMService } from "../src/server/llm/types.js";
import {
  getPublicSettingsAsync,
  isLocalOpenAICompatibleUrl,
  resolveRuntimeLLMConfigAsync,
  updateSettingsAsync,
} from "../src/server/settings/settingsRepo.js";
import {
  assertSpendCircuitClosed,
  getSsmProviderSecrets,
  resetSsmCachesForTests,
  setSsmClientForTests,
} from "../src/server/settings/ssmSecretsCache.js";
import { validateCloudOpenAIBaseUrl } from "../src/server/settings/urlAllowlist.js";

afterEach(() => {
  setSsmClientForTests(null);
  resetSsmCachesForTests();
  resetBedrockStateForTests();
  resetLlmCircuitBreakersForTests();
  setModelCatalogTransportForTests(null);
  resetModelCatalogCacheForTests();
  clearJwtVerifierCacheForTests();
});

describe("SSM Parameter Store cache & spend circuit breaker", () => {
  it("coalesces concurrent calls, caches negatively for 10m TTL, and trips 503 CIRCUIT_OPEN on 30s TTL", async () => {
    let pathCalls = 0;
    let paramCalls = 0;
    let circuitVal = "false";

    setSsmClientForTests({
      async send(cmd: unknown) {
        const command = cmd as { input?: Record<string, unknown>; constructor?: { name?: string } };
        if (command.constructor?.name === "GetParametersByPathCommand") {
          pathCalls += 1;
          // Simulate empty first fetch (negative cache), then populated after TTL
          if (pathCalls === 1) {
            return { Parameters: [] };
          }
          return {
            Parameters: [
              { Name: "/skilling/prod/providers/gemini/api-key", Value: "AIzaSsmKey" },
              { Name: "/skilling/prod/providers/openai/base-url", Value: "https://custom.llm.example.com/v1" },
            ],
          };
        }
        paramCalls += 1;
        if (circuitVal === "not_found") {
          const err = new Error("Parameter not found");
          err.name = "ParameterNotFound";
          throw err;
        }
        return { Parameter: { Value: circuitVal } };
      },
    });

    const env: NodeJS.ProcessEnv = {
      SKILLING_CLOUD_MODE: "true",
      SSM_PROVIDER_PATH_PREFIX: "/skilling/prod/providers",
      SSM_CACHE_TTL_MS: "600000",
    };

    const t0 = 1_000_000;
    const [a, b] = await Promise.all([
      getSsmProviderSecrets(env, t0),
      getSsmProviderSecrets(env, t0),
    ]);
    expect(pathCalls).toBe(1);
    expect(a).toEqual({});
    expect(b).toEqual({});

    // Negative cache remains valid inside 10m TTL
    const cachedEmpty = await getSsmProviderSecrets(env, t0 + 300_000);
    expect(pathCalls).toBe(1);
    expect(cachedEmpty).toEqual({});

    // Expired after 10m TTL
    const refreshed = await getSsmProviderSecrets(env, t0 + 600_001);
    expect(pathCalls).toBe(2);
    expect(refreshed.geminiApiKey).toBe("AIzaSsmKey");
    expect(refreshed.openaiBaseUrl).toBe("https://custom.llm.example.com/v1");

    // Circuit breaker: ParameterNotFound treated as closed
    circuitVal = "not_found";
    await expect(assertSpendCircuitClosed(env, t0)).resolves.toBeUndefined();
    expect(paramCalls).toBe(1);

    // Within 30s TTL: cached closed
    circuitVal = "true";
    await expect(assertSpendCircuitClosed(env, t0 + 15_000)).resolves.toBeUndefined();
    expect(paramCalls).toBe(1);

    // After 30s TTL: trips 503 CIRCUIT_OPEN
    await expect(assertSpendCircuitClosed(env, t0 + 30_001)).rejects.toMatchObject({
      status: 503,
      code: "CIRCUIT_OPEN",
    });
    expect(paramCalls).toBe(2);
  });
});

describe("Cloud settings lockdown & OpenAI baseUrl SSRF allowlist", () => {
  it("blocks DB apiKeys, hides 4-char hints, and blocks SSRF/exfiltration URLs across all 3 paths", async () => {
    setSsmClientForTests({
      async send(cmd: unknown) {
        const command = cmd as { constructor?: { name?: string } };
        if (command.constructor?.name === "GetParametersByPathCommand") {
          return {
            Parameters: [
              { Name: "/skilling/prod/providers/openrouter/api-key", Value: "sk-or-ssm-secret-7777" },
              { Name: "/skilling/prod/providers/anthropic/api-key", Value: "sk-ant-ssm-secret-9999" },
              { Name: "/skilling/prod/providers/openai/api-key", Value: "sk-openai-ssm-8888" },
            ],
          };
        }
        return { Parameter: { Value: "false" } };
      },
    });

    const store = await openSqliteDataStore(":memory:");
    const cloudEnv: NodeJS.ProcessEnv = {
      SKILLING_CLOUD_MODE: "true",
      LLM_FALLBACK_PROVIDER: "anthropic",
      LLM_FALLBACK_MODEL: "claude-sonnet-4-5",
    };

    try {
      expect(isLocalOpenAICompatibleUrl("http://localhost:11434/v1", cloudEnv)).toBe(false);

      const settings = await getPublicSettingsAsync(store, cloudEnv);
      expect(settings.cloudMode).toBe(true);
      expect(settings.llmProvider).toBe("bedrock");
      expect(settings.keys.bedrock).toEqual({
        configured: true,
        source: "iam",
        hint: null,
      });
      expect(settings.keys.anthropic).toEqual({
        configured: true,
        source: "ssm",
        hint: null,
      });
      expect(settings.keys.openrouter).toEqual({
        configured: true,
        source: "ssm",
        hint: null,
      });
      expect(JSON.stringify(settings)).not.toContain("9999");
      expect(JSON.stringify(settings)).not.toContain("7777");

      const openrouterRuntime = await resolveRuntimeLLMConfigAsync(
        store,
        cloudEnv,
        { provider: "openrouter", model: "anthropic/claude-sonnet-4.6" },
        "socratic"
      );
      expect(openrouterRuntime.baseUrl).toBe("https://openrouter.ai/api/v1");
      expect(openrouterRuntime.apiKey).toBe("sk-or-ssm-secret-7777");

      await expect(
        updateSettingsAsync(
          store,
          { apiKeys: { gemini: "AIzaClientKey" } },
          cloudEnv
        )
      ).rejects.toMatchObject({ status: 400, code: "CLOUD_SECRETS_READONLY" });

      await expect(
        resolveRuntimeLLMConfigAsync(
          store,
          cloudEnv,
          { provider: "anthropic", apiKey: "sk-client-supplied" },
          "ping"
        )
      ).rejects.toMatchObject({ status: 400, code: "CLOUD_SECRETS_READONLY" });

      for (const dangerousUrl of [
        "http://api.openai.com/v1",
        "https://169.254.169.254/latest/meta-data",
        "https://127.0.0.1:9001/2018-06-01",
        "https://[::1]/v1",
        "https://[fd00:ec2::254]/v1",
        "https://localhost/v1",
        "https://api.openai.com:8443/v1",
        "https://evil-exfiltrator.example.com/v1",
        "https://api.openai.com/v1?leak=1",
      ]) {
        expect(() => validateCloudOpenAIBaseUrl(dangerousUrl)).toThrow(HttpError);
        await expect(
          updateSettingsAsync(store, { openaiBaseUrl: dangerousUrl }, cloudEnv)
        ).rejects.toMatchObject({ status: 400, code: "UNALLOWED_BASE_URL" });
        await expect(
          resolveRuntimeLLMConfigAsync(
            store,
            cloudEnv,
            { provider: "openai_compatible", baseUrl: dangerousUrl },
            "ping"
          )
        ).rejects.toMatchObject({ status: 400, code: "UNALLOWED_BASE_URL" });
        await expect(
          openaiCompatibleProvider.ping({
            provider: "openai_compatible",
            model: "gpt-4.1",
            baseUrl: dangerousUrl,
            apiKey: "sk-openai-ssm-8888",
            cloudMode: true,
          })
        ).rejects.toMatchObject({ status: 400, code: "UNALLOWED_BASE_URL" });
      }

      const okUrl = validateCloudOpenAIBaseUrl("https://openrouter.ai/api/v1/");
      expect(okUrl).toBe("https://openrouter.ai/api/v1");
    } finally {
      await store.close();
    }
  });
});

describe("Bedrock Converse, 1h prompt caching, tool validation & zero-byte failover", () => {
  it("exceeds 2,450 tokens on static prefix, selects cachePoint TTL by model family, and handles streamed tools + flex fallback", async () => {
    expect(estimateSocraticStaticPrefixTokens()).toBeGreaterThanOrEqual(2450);
    expect(SOCRATIC_STATIC_SYSTEM_PROMPT.length).toBeGreaterThanOrEqual(8000);

    expect(resolveBedrockCacheMode("us.anthropic.claude-sonnet-4-6")).toBe("1h");
    expect(resolveBedrockCacheMode("us.amazon.ergo-1.0")).toBe("5m");
    expect(
      resolveBedrockCacheMode(
        "arn:aws:bedrock:us-east-1:123456789012:application-inference-profile/skilling-socratic-v2",
        { BEDROCK_PROFILE_SOCRATIC_TARGET_MODEL: "us.amazon.ergo-1.0" }
      )
    ).toBe("5m");
    expect(resolveBedrockCacheMode("us.amazon.nova-lite-v1:0")).toBe("5m");
    expect(supportsBedrockTemperature("us.amazon.ergo-1.0")).toBe(false);
    expect(
      supportsBedrockTemperature(
        "arn:aws:bedrock:us-east-1:123456789012:application-inference-profile/skilling-socratic-v2",
        "socratic",
        { BEDROCK_PROFILE_SOCRATIC_TARGET_MODEL: "us.amazon.ergo-1.0" }
      )
    ).toBe(false);
    expect(supportsBedrockTemperature("us.anthropic.claude-sonnet-4-6")).toBe(true);
    expect(supportsBedrockServiceTier("us.amazon.ergo-1.0")).toBe(false);
    expect(supportsBedrockServiceTier("us.anthropic.claude-sonnet-4-6")).toBe(true);
    expect(resolveBedrockCacheMode("us.anthropic.claude-haiku-4-5-20251001-v1:0")).toBe("none");
    expect(resolveBedrockCacheMode("us.anthropic.claude-opus-4-6-v1")).toBe("none");

    // Tool call validation rejects unknown subskillId and invalid level
    const validSubskills = [{ id: "sub-1", title: "B-Tree Indexing" }];
    expect(
      validateSocraticToolCall(
        "record_subskill_check",
        {
          subskillId: "unknown-id",
          passed: true,
          checkType: "unprompted_recall",
          newLevel: 3,
        },
        validSubskills
      ).ok
    ).toBe(false);
    expect(
      validateSocraticToolCall(
        "record_subskill_check",
        {
          subskillId: "sub-1",
          passed: true,
          checkType: "unprompted_recall",
          newLevel: 9,
        },
        validSubskills
      ).ok
    ).toBe(false);

    const capturedCommands: Array<ConverseCommand | ConverseStreamCommand> = [];
    let streamRound = 0;
    let jsonAttempt = 0;

    setBedrockClientForTests({
      async send(cmd) {
        capturedCommands.push(cmd);
        if (cmd instanceof ConverseStreamCommand) {
          streamRound += 1;
          if (streamRound === 1) {
            async function* round1Events() {
              yield {
                contentBlockStart: {
                  contentBlockIndex: 0,
                  start: {
                    toolUse: {
                      toolUseId: "tu-1",
                      name: "record_subskill_check",
                    },
                  },
                },
              };
              yield {
                contentBlockDelta: {
                  contentBlockIndex: 0,
                  delta: {
                    toolUse: {
                      input: '{"subskillId":"sub-1","passed":true,',
                    },
                  },
                },
              };
              yield {
                contentBlockDelta: {
                  contentBlockIndex: 0,
                  delta: {
                    toolUse: {
                      input: '"checkType":"unprompted_recall","newLevel":3}',
                    },
                  },
                },
              };
              yield { contentBlockStop: { contentBlockIndex: 0 } };
              yield { messageStop: { stopReason: "tool_use" } };
              yield {
                metadata: {
                  usage: {
                    inputTokens: 2600,
                    outputTokens: 45,
                    cacheReadInputTokens: 2450,
                    cacheWriteInputTokens: 0,
                  },
                },
              };
            }
            return { stream: round1Events() } as never;
          }
          async function* round2Events() {
            yield {
              contentBlockDelta: {
                contentBlockIndex: 0,
                delta: {
                  text: "Why does a leading wildcard defeat that B-tree range scan?",
                },
              },
            };
            yield { messageStop: { stopReason: "end_turn" } };
            yield {
              metadata: {
                usage: {
                  inputTokens: 2700,
                  outputTokens: 18,
                  cacheReadInputTokens: 2450,
                  cacheWriteInputTokens: 0,
                },
              },
            };
          }
          return { stream: round2Events() } as never;
        }

        // ConverseCommand (generateJson)
        jsonAttempt += 1;
        if (jsonAttempt === 1) {
          const err = new Error("serviceTier flex is not supported for this model");
          err.name = "ValidationException";
          throw err;
        }
        return {
          output: {
            message: {
              role: "assistant",
              content: [
                {
                  text: '{"cards":[{"subskillId":"sub-1","cardType":"why_reasoning","front":"Front?","back":"Back."}]}',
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
      model: "us.anthropic.claude-sonnet-4-6",
      baseUrl: "",
      cloudMode: true,
      bedrockConfigured: true,
      bedrockProfileArns: {
        socratic: "arn:aws:bedrock:us-east-1:123456789012:application-inference-profile/socratic-1",
      },
    }));

    const events = [];
    for await (const ev of service.streamSocraticTurn({
      topicTitle: "PostgreSQL Indexes",
      topicDescription: "",
      targetLevel: 4,
      tutorPhase: "teaching",
      difficultyBias: 0,
      subskills: [
        {
          id: "sub-1",
          title: "B-Tree Indexing",
          level: 2,
          independentChecks: 1,
          unpromptedRecallPassed: false,
        },
      ],
      openMisconceptions: [],
      history: [],
      userMessage: "Index keys are ordered left-to-right.",
    })) {
      events.push(ev);
    }

    expect(streamRound).toBe(2);
    expect(events.some((e) => e.type === "state_patch" && e.subskillCheck?.newLevel === 3)).toBe(true);
    expect(events.some((e) => e.type === "text_delta")).toBe(true);
    const doneEv = events.find((e) => e.type === "done");
    expect(doneEv?.type === "done" && doneEv.usage?.cacheReadInputTokens).toBe(4900);

    const firstStreamCmd = capturedCommands[0] as ConverseStreamCommand;
    expect(firstStreamCmd.input.inferenceConfig?.maxTokens).toBe(1024);
    expect(firstStreamCmd.input.system?.[1]).toEqual({
      cachePoint: { type: "default", ttl: "1h" },
    });

    // Flashcard extraction: prefill-free + flex->default fallback memoization
    const cards = await service.extractFlashcardsFromSession({
      topicTitle: "PostgreSQL",
      subskills: [{ id: "sub-1", title: "B-Tree Indexing" }],
      transcript: [{ role: "user", content: "hi" }],
      existingFronts: [],
    });
    expect(cards).toHaveLength(1);
    expect(jsonAttempt).toBe(2);

    const converseCmds = capturedCommands.filter(
      (c): c is ConverseCommand => c instanceof ConverseCommand
    );
    expect(converseCmds[0]?.input.serviceTier).toEqual({ type: "flex" });
    expect(converseCmds[1]?.input.serviceTier).toEqual({ type: "default" });
    // Ensure zero assistant prefill messages
    for (const c of converseCmds) {
      const lastMsg = c.input.messages?.[c.input.messages.length - 1];
      expect(lastMsg?.role).toBe("user");
    }

    // Subsequent call remembers flex is unsupported and skips flex straight to default
    await bedrockProvider.generateJson(
      {
        provider: "bedrock",
        model: "us.anthropic.claude-sonnet-4-6",
        baseUrl: "",
      },
      {
        systemPrompt: "Extract",
        messages: [{ role: "user", content: "test" }],
        task: "extraction",
      },
      (await import("zod")).z.object({ cards: (await import("zod")).z.array((await import("zod")).z.unknown()) })
    );
    const latestConverse = capturedCommands[capturedCommands.length - 1] as ConverseCommand;
    expect(latestConverse.input.serviceTier).toEqual({ type: "default" });
  });

  it("enforces zero-byte-emitted SSE failover gate and trips 60s 3-strike per-model breaker", async () => {
    setSsmClientForTests({
      async send() {
        return { Parameter: { Value: "false" } };
      },
    });

    let primaryCalls = 0;
    let fallbackCalls = 0;
    let mode: "pre_token_fail" | "post_token_fail" | "ttfb_hang" = "pre_token_fail";

    setBedrockClientForTests({
      async send(cmd) {
        if (cmd.input.modelId === "us.anthropic.claude-sonnet-4-6") {
          primaryCalls += 1;
          if (mode === "pre_token_fail") {
            const err = new Error("Throttled");
            err.name = "ThrottlingException";
            throw err;
          }
          if (mode === "ttfb_hang") {
            return {
              stream: {
                async *[Symbol.asyncIterator]() {
                  await new Promise((resolve) => setTimeout(resolve, 200));
                  yield { contentBlockDelta: { contentBlockIndex: 0, delta: { text: "late" } } };
                },
              },
            } as never;
          }
          // post_token_fail: emits partial prose then crashes
          return {
            stream: {
              async *[Symbol.asyncIterator]() {
                yield { contentBlockDelta: { contentBlockIndex: 0, delta: { text: "Partial " } } };
                const err = new Error("Stream interrupted");
                err.name = "ServiceUnavailableException";
                throw err;
              },
            },
          } as never;
        }

        // Fallback model
        fallbackCalls += 1;
        return {
          stream: {
            async *[Symbol.asyncIterator]() {
              yield { contentBlockDelta: { contentBlockIndex: 0, delta: { text: "Fallback OK?" } } };
              yield { messageStop: { stopReason: "end_turn" } };
            },
          },
        } as never;
      },
    });

    const service = createLLMService(
      () => ({
        provider: "bedrock",
        model: "us.anthropic.claude-sonnet-4-6",
        baseUrl: "",
        cloudMode: true,
        bedrockConfigured: true,
        fallbackConfig: {
          provider: "bedrock",
          model: "us.amazon.nova-pro-v1:0",
          baseUrl: "",
          cloudMode: true,
          bedrockConfigured: true,
        },
      }),
      { ttfbTimeoutMs: 40 }
    );

    const turnInput = {
      topicTitle: "TLS",
      topicDescription: "",
      targetLevel: 4 as const,
      tutorPhase: "teaching" as const,
      difficultyBias: 0,
      subskills: [],
      openMisconceptions: [],
      history: [],
      userMessage: "Explain ALPN",
    };

    // 1. Pre-token failure fails over cleanly to fallback model
    const firstTurn: string[] = [];
    for await (const ev of service.streamSocraticTurn(turnInput)) {
      if (ev.type === "text_delta") firstTurn.push(ev.delta);
    }
    expect(firstTurn.join("")).toBe("Fallback OK?");
    expect(primaryCalls).toBe(1);
    expect(fallbackCalls).toBe(1);

    // 2. TTFB timeout before first byte also fails over cleanly
    mode = "ttfb_hang";
    const ttfbTurn: string[] = [];
    for await (const ev of service.streamSocraticTurn(turnInput)) {
      if (ev.type === "text_delta") ttfbTurn.push(ev.delta);
    }
    expect(ttfbTurn.join("")).toBe("Fallback OK?");
    expect(primaryCalls).toBe(2);
    expect(fallbackCalls).toBe(2);

    // 3. Post-token failure MUST NOT switch to fallback (would corrupt conversation)
    mode = "post_token_fail";
    await expect(async () => {
      for await (const _ of service.streamSocraticTurn(turnInput)) {
        // consume
      }
    }).rejects.toThrow(/Stream interrupted/);
    expect(primaryCalls).toBe(3);
    expect(fallbackCalls).toBe(2);

    // 4. After 3 transient failures, 60s breaker routes directly to fallback without touching primary
    const breakerTurn: string[] = [];
    for await (const ev of service.streamSocraticTurn(turnInput)) {
      if (ev.type === "text_delta") breakerTurn.push(ev.delta);
    }
    expect(breakerTurn.join("")).toBe("Fallback OK?");
    expect(primaryCalls).toBe(3);
    expect(fallbackCalls).toBe(3);
  });

  it("omits serviceTier after default tier ValidationException and continues preamble tool_use turns", async () => {
    const jsonCalls: ConverseCommand[] = [];
    const pingCalls: ConverseCommand[] = [];
    const streamCalls: ConverseStreamCommand[] = [];
    let streamRound = 0;

    setBedrockClientForTests({
      async send(cmd) {
        if (cmd instanceof ConverseCommand) {
          const isPing =
            cmd.input.messages?.[0]?.content?.[0]?.text === "Reply with OK.";
          if (isPing) {
            pingCalls.push(cmd);
            if (cmd.input.serviceTier) {
              const err = new Error(
                "The provided service tier is not supported for this model."
              );
              err.name = "ValidationException";
              throw err;
            }
            return {
              output: {
                message: { role: "assistant", content: [{ text: "OK" }] },
              },
            } as never;
          }

          jsonCalls.push(cmd);
          if (cmd.input.serviceTier) {
            const err = new Error(
              "The provided service tier is not supported for this model."
            );
            err.name = "ValidationException";
            throw err;
          }
          return {
            output: {
              message: {
                role: "assistant",
                content: [{ text: '{"ok":true}' }],
              },
            },
            usage: { inputTokens: 20, outputTokens: 5, totalTokens: 25 },
          } as never;
        }

        if (cmd instanceof ConverseStreamCommand) {
          streamCalls.push(cmd);
          streamRound += 1;
          if (streamRound === 1) {
            async function* round1Events() {
              yield {
                contentBlockDelta: {
                  contentBlockIndex: 0,
                  delta: { text: "Noted. Let me set up your skill map now." },
                },
              };
              yield { contentBlockStop: { contentBlockIndex: 0 } };
              yield {
                contentBlockStart: {
                  contentBlockIndex: 1,
                  start: {
                    toolUse: {
                      toolUseId: "tu-map-1",
                      name: "set_skill_map",
                    },
                  },
                },
              };
              yield {
                contentBlockDelta: {
                  contentBlockIndex: 1,
                  delta: {
                    toolUse: {
                      input:
                        '{"subskills":[{"title":"Routing & gateways","level":2}]}',
                    },
                  },
                },
              };
              yield { contentBlockStop: { contentBlockIndex: 1 } };
              yield { messageStop: { stopReason: "tool_use" } };
            }
            return { stream: round1Events() } as never;
          }

          if (streamRound === 2) {
            const lastMsg = cmd.input.messages?.[cmd.input.messages.length - 1];
            const toolResultText =
              lastMsg?.content?.[0]?.toolResult?.content?.[0]?.text ?? "{}";
            const parsedResult = JSON.parse(toolResultText) as {
              subskills?: Array<{ id: string; title: string }>;
            };
            const generatedId = parsedResult.subskills?.[0]?.id ?? "missing";

            async function* round2Events() {
              yield {
                contentBlockStart: {
                  contentBlockIndex: 0,
                  start: {
                    toolUse: {
                      toolUseId: "tu-phase-2",
                      name: "set_tutor_phase",
                    },
                  },
                },
              };
              yield {
                contentBlockDelta: {
                  contentBlockIndex: 0,
                  delta: {
                    toolUse: {
                      input: JSON.stringify({
                        tutorPhase: "teaching",
                        currentSubskillId: generatedId,
                      }),
                    },
                  },
                },
              };
              yield { contentBlockStop: { contentBlockIndex: 0 } };
              yield { messageStop: { stopReason: "tool_use" } };
            }
            return { stream: round2Events() } as never;
          }

          async function* round3Events() {
            yield {
              contentBlockDelta: {
                contentBlockIndex: 0,
                delta: { text: "What does route metric 100 change?" },
              },
            };
            yield { contentBlockStop: { contentBlockIndex: 0 } };
            yield { messageStop: { stopReason: "end_turn" } };
          }
          return { stream: round3Events() } as never;
        }

        throw new Error("Unexpected command");
      },
    });

    const { z } = await import("zod");
    const jsonSchema = z.object({ ok: z.boolean() });
    const jsonModelConfig = {
      provider: "bedrock" as const,
      model: "us.amazon.nova-lite-v1:0",
      baseUrl: "",
      cloudMode: true,
      bedrockConfigured: true,
    };

    // 1. generateJson falls back flex -> default -> undefined and memoizes unsupported serviceTier
    const firstJson = await bedrockProvider.generateJson(
      jsonModelConfig,
      {
        systemPrompt: "Return ok",
        messages: [{ role: "user", content: "go" }],
        task: "extraction",
      },
      jsonSchema
    );
    expect(firstJson).toEqual({ ok: true });
    expect(jsonCalls).toHaveLength(3);
    expect(jsonCalls[0]?.input.serviceTier).toEqual({ type: "flex" });
    expect(jsonCalls[1]?.input.serviceTier).toEqual({ type: "default" });
    expect(jsonCalls[2]?.input.serviceTier).toBeUndefined();

    const secondJson = await bedrockProvider.generateJson(
      jsonModelConfig,
      {
        systemPrompt: "Return ok again",
        messages: [{ role: "user", content: "go" }],
        task: "extraction",
      },
      jsonSchema
    );
    expect(secondJson).toEqual({ ok: true });
    expect(jsonCalls).toHaveLength(4);
    expect(jsonCalls[3]?.input.serviceTier).toBeUndefined();

    // 2. ping falls back default -> undefined on service tier ValidationException
    const pingRes = await bedrockProvider.ping({
      provider: "bedrock",
      model: "us.anthropic.claude-haiku-4-5-20251001-v1:0",
      baseUrl: "",
      cloudMode: true,
      bedrockConfigured: true,
    });
    expect(pingRes.model).toBe("us.anthropic.claude-haiku-4-5-20251001-v1:0");
    expect(pingCalls).toHaveLength(2);
    expect(pingCalls[0]?.input.serviceTier).toEqual({ type: "default" });
    expect(pingCalls[1]?.input.serviceTier).toBeUndefined();

    // 3. streamBedrockSocraticTurn continues across preamble + set_skill_map -> set_tutor_phase -> question
    const socraticEvents = [];
    for await (const ev of streamBedrockSocraticTurn(
      {
        provider: "bedrock",
        model: "us.anthropic.claude-sonnet-4-6",
        baseUrl: "",
        cloudMode: true,
        bedrockConfigured: true,
      },
      {
        topicTitle: "Linux Networking",
        topicDescription: "",
        targetLevel: 4,
        tutorPhase: "diagnostic",
        difficultyBias: 0,
        subskills: [],
        openMisconceptions: [],
        history: [],
        userMessage: "I don't know that answer.",
      }
    )) {
      socraticEvents.push(ev);
    }

    expect(streamCalls).toHaveLength(3);
    const skillPatch = socraticEvents.find(
      (e) => e.type === "state_patch" && Boolean(e.subskills)
    );
    const phasePatch = socraticEvents.find(
      (e) => e.type === "state_patch" && e.tutorPhase === "teaching"
    );
    expect(skillPatch?.type === "state_patch" && skillPatch.subskills?.[0]?.title).toBe(
      "Routing & gateways"
    );
    expect(phasePatch?.type === "state_patch" && phasePatch.currentSubskillId).toBe(
      skillPatch?.type === "state_patch" ? skillPatch.subskills?.[0]?.id : undefined
    );
    const doneEvent = socraticEvents.find((e) => e.type === "done");
    expect(doneEvent?.type === "done" && doneEvent.fullText).toBe(
      "Noted. Let me set up your skill map now.\n\nWhat does route metric 100 change?"
    );
  });

  it("omits temperature proactively for Amazon Ergo and retries/memoizes on temperature ValidationException", async () => {
    const captured: ConverseCommand[] = [];
    let unknownModelPingAttempts = 0;

    setBedrockClientForTests({
      async send(cmd) {
        if (!(cmd instanceof ConverseCommand)) {
          throw new Error("Unexpected command type");
        }
        captured.push(cmd);

        if (cmd.input.modelId === "us.custom.reasoning-v1" && cmd.input.inferenceConfig?.temperature !== undefined) {
          unknownModelPingAttempts += 1;
          const err = new Error(
            "This model doesn't support the temperature field. Remove temperature and try again."
          );
          err.name = "ValidationException";
          throw err;
        }

        return {
          output: {
            message: {
              role: "assistant",
              content: [{ text: JSON.stringify({ ok: true }) }],
            },
          },
          usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
        } as never;
      },
    });

    // 1. Amazon Ergo 1.0 omits temperature & serviceTier proactively and raises maxTokens
    await bedrockProvider.ping({
      provider: "bedrock",
      model: "us.amazon.ergo-1.0",
      baseUrl: "",
      cloudMode: true,
      bedrockConfigured: true,
    });
    expect(captured[0]?.input.inferenceConfig).toEqual({ maxTokens: 2048 });
    expect("temperature" in (captured[0]?.input.inferenceConfig ?? {})).toBe(false);
    expect(captured[0]?.input.serviceTier).toBeUndefined();

    const ergoJson = await bedrockProvider.generateJson(
      {
        provider: "bedrock",
        model: "us.amazon.ergo-1.0",
        baseUrl: "",
        cloudMode: true,
        bedrockConfigured: true,
      },
      {
        systemPrompt: "Return JSON",
        messages: [{ role: "user", content: "hi" }],
      },
      z.object({ ok: z.boolean() })
    );
    expect(ergoJson).toEqual({ ok: true });
    expect(captured[1]?.input.inferenceConfig).toEqual({ maxTokens: 8192 });
    expect("temperature" in (captured[1]?.input.inferenceConfig ?? {})).toBe(false);
    expect(captured[1]?.input.serviceTier).toBeUndefined();

    // 2. Unlisted model that rejects temperature retries without it and memoizes
    await bedrockProvider.ping({
      provider: "bedrock",
      model: "us.custom.reasoning-v1",
      baseUrl: "",
      cloudMode: true,
      bedrockConfigured: true,
    });
    expect(unknownModelPingAttempts).toBe(1);
    expect(captured[2]?.input.inferenceConfig?.temperature).toBe(0);
    expect("temperature" in (captured[3]?.input.inferenceConfig ?? {})).toBe(false);

    const jsonRes = await bedrockProvider.generateJson(
      {
        provider: "bedrock",
        model: "us.custom.reasoning-v1",
        baseUrl: "",
        cloudMode: true,
        bedrockConfigured: true,
      },
      {
        systemPrompt: "Return JSON",
        messages: [{ role: "user", content: "hi" }],
      },
      z.object({ ok: z.boolean() })
    );
    expect(jsonRes).toEqual({ ok: true });
    expect(captured).toHaveLength(5);
    expect("temperature" in (captured[4]?.input.inferenceConfig ?? {})).toBe(false);
  });
});

describe("API auth, rate limits, 64KB body cap, SSE heartbeats & Lambda bridge", () => {
  it("keeps shallow /api/health at 0 DB queries while enforcing JWT, origin secret, 413 body cap, and 429 limits", async () => {
    let pingCount = 0;
    const baseStore = await openSqliteDataStore(":memory:");
    const wrappedStore: DataStore = {
      ...baseStore,
      async ping() {
        pingCount += 1;
        return baseStore.ping();
      },
    };

    const rateLimiter = createRateLimiter();
    const server = createAppServer({
      store: wrappedStore,
      env: {
        SKILLING_AUTH_MODE: "cognito",
        ALLOWED_COGNITO_SUB: "owner-sub-1",
        ORIGIN_VERIFY_SECRET: "edge-secret-xyz",
      },
      rateLimiter,
      sseHeartbeatMs: 20,
      verifyTokenOverride: async (token) => {
        if (token === "owner-token") return { sub: "owner-sub-1" };
        if (token === "other-token") return { sub: "intruder-sub-2" };
        throw new Error("bad token");
      },
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    try {
      // Missing origin header -> 403
      const noOriginRes = await fetch(`${baseUrl}/api/health`);
      expect(noOriginRes.status).toBe(403);

      // Shallow /api/health succeeds without JWT and executes 0 DB queries
      const healthRes = await fetch(`${baseUrl}/api/health`, {
        headers: { "x-origin-verify": "edge-secret-xyz" },
      });
      expect(healthRes.status).toBe(200);
      expect(pingCount).toBe(0);

      // Deep health & overview require Bearer token (401)
      const unauthOverview = await fetch(`${baseUrl}/api/overview`, {
        headers: { "x-origin-verify": "edge-secret-xyz" },
      });
      expect(unauthOverview.status).toBe(401);

      // Wrong Cognito sub -> 403
      const wrongSubRes = await fetch(`${baseUrl}/api/overview`, {
        headers: {
          "x-origin-verify": "edge-secret-xyz",
          Authorization: "Bearer other-token",
        },
      });
      expect(wrongSubRes.status).toBe(403);

      // Deep health with valid token runs DB ping
      const deepRes = await fetch(`${baseUrl}/api/health?deep=1`, {
        headers: {
          "x-origin-verify": "edge-secret-xyz",
          Authorization: "Bearer owner-token",
        },
      });
      expect(deepRes.status).toBe(200);
      expect(pingCount).toBe(1);

      // Body > 64 KB -> 413 PAYLOAD_TOO_LARGE
      const hugePayload = JSON.stringify({ title: "x".repeat(70_000) });
      const tooLargeRes = await fetch(`${baseUrl}/api/topics`, {
        method: "POST",
        headers: {
          "x-origin-verify": "edge-secret-xyz",
          Authorization: "Bearer owner-token",
          "Content-Type": "application/json",
        },
        body: hugePayload,
      });
      expect(tooLargeRes.status).toBe(413);
      const errBody = (await tooLargeRes.json()) as { error: { code: string } };
      expect(errBody.error.code).toBe("PAYLOAD_TOO_LARGE");

      // LLM token bucket burst = 6 -> 7th request gets 429 RATE_LIMITED
      for (let i = 0; i < 6; i += 1) {
        const res = await fetch(`${baseUrl}/api/settings/test-llm`, {
          method: "POST",
          headers: {
            "x-origin-verify": "edge-secret-xyz",
            Authorization: "Bearer owner-token",
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ provider: "gemini" }),
        });
        expect(res.status).toBe(200);
      }
      const throttledRes = await fetch(`${baseUrl}/api/settings/test-llm`, {
        method: "POST",
        headers: {
          "x-origin-verify": "edge-secret-xyz",
          Authorization: "Bearer owner-token",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ provider: "gemini" }),
      });
      expect(throttledRes.status).toBe(429);
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.close((e) => (e ? reject(e) : resolve()))
      );
      await wrappedStore.close();
    }
  });

  it("enforces max-2 concurrent SSE streams, emits : connected and : keepalive heartbeats, and maps Lambda Function URL v2 events", async () => {
    const db = openDatabase(":memory:");
    const store = await openSqliteDataStore(":memory:");
    const topic = await store.createTopic({ title: "Distributed Locks", targetLevel: 4 });
    const session = await store.createSession(topic.id);

    let abortedCount = 0;
    const mockLlm: LLMService = {
      async *streamSocraticTurn(input) {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 75);
          input.signal?.addEventListener(
            "abort",
            () => {
              abortedCount += 1;
              clearTimeout(timer);
              resolve();
            },
            { once: true }
          );
        });
        if (input.signal?.aborted) return;
        yield { type: "text_delta", delta: "What happens on clock skew?" };
        yield { type: "done", fullText: "What happens on clock skew?" };
      },
      async extractFlashcardsFromSession() {
        return [];
      },
      async planKbEntries() {
        return { suggestions: [] };
      },
      async generateKbEntry(input) {
        return {
          title: input.requestedTitle,
          shortDescription: "Short test description.",
          appliesTo: ["PostgreSQL"],
          confidence: 0.9,
          body: {
            oneSentence: "Test concept.",
            mentalModel: "Mental model.",
            howItWorksMarkdown: "Details.",
            flowSteps: [],
            misconceptions: [],
            whyItMatters: "Matters.",
            callouts: [],
            checkYourself: [],
          },
          relatedLinks: [],
        };
      },
      async testConnection(cfg) {
        return { ok: true, provider: cfg.provider, model: cfg.model, latencyMs: 1, message: "ok" };
      },
    };

    const handler = createAppHandler({
      store,
      llmService: mockLlm,
      sseHeartbeatMs: 25,
    });

    const streamState = new WeakMap<
      LambdaResponseStream,
      {
        statusCode: number;
        headers: Record<string, string>;
        pendingPrelude?: { statusCode: number; headers: Record<string, string> };
        chunks: string[];
      }
    >();

    const sharedRuntime = {
      HttpResponseStream: {
        from(
          underlying: LambdaResponseStream,
          prelude: { statusCode: number; headers: Record<string, string> }
        ) {
          const st = streamState.get(underlying);
          if (st) {
            st.pendingPrelude = prelude;
          }
          return underlying;
        },
      },
    };

    const makeStream = () => {
      const emitter = new EventEmitter();
      const chunks: string[] = [];

      const stream: LambdaResponseStream = {
        write(chunk) {
          const st = streamState.get(stream);
          if (st?.pendingPrelude) {
            st.statusCode = st.pendingPrelude.statusCode;
            st.headers = st.pendingPrelude.headers;
            st.pendingPrelude = undefined;
          }
          chunks.push(
            typeof chunk === "string"
              ? chunk
              : Buffer.from(chunk).toString("utf8")
          );
          return true;
        },
        end() {},
        on(ev, listener) {
          emitter.on(ev, listener);
          return stream;
        },
      };

      streamState.set(stream, { statusCode: 0, headers: {}, chunks });

      return {
        stream,
        emitClose: () => emitter.emit("close"),
        getOutput: () => {
          const st = streamState.get(stream)!;
          return {
            statusCode: st.statusCode,
            headers: st.headers,
            body: st.chunks.join(""),
          };
        },
      };
    };

    const lambdaInvoke = createLambdaStreamHandler(handler, sharedRuntime);

    // Invoke 2 concurrent streams + 3rd gets 429 TOO_MANY_STREAMS
    const s1 = makeStream();
    const s2 = makeStream();
    const s3 = makeStream();

    const makeEvent = (bodyObj: unknown) => ({
      rawPath: `/api/sessions/${session.id}/messages`,
      rawQueryString: "",
      cookies: ["skilling_sid=abc", "pref=1"],
      headers: { "content-type": "application/json" },
      body: Buffer.from(JSON.stringify(bodyObj)).toString("base64"),
      isBase64Encoded: true,
      requestContext: { http: { method: "POST" } },
    });

    const p1 = lambdaInvoke(makeEvent({ content: "Turn 1" }), s1.stream);
    const p2 = lambdaInvoke(makeEvent({ content: "Turn 2" }), s2.stream);

    // Wait a microtask tick so p1 & p2 acquire SSE slots
    await new Promise((r) => setTimeout(r, 5));
    await lambdaInvoke(makeEvent({ content: "Turn 3" }), s3.stream);
    expect(s3.getOutput().statusCode).toBe(429);
    expect(s3.getOutput().headers["content-length"]).toBeUndefined();
    expect(JSON.parse(s3.getOutput().body).error.code).toBe("TOO_MANY_STREAMS");

    // Simulate client disconnect on s1 -> aborts upstream LLM
    s1.emitClose();
    await Promise.all([p1, p2]);
    expect(abortedCount).toBe(1);

    const out2 = s2.getOutput();
    expect(out2.statusCode).toBe(200);
    // Hop-by-hop connection header must be stripped for Lambda HTTP/2 framing
    expect(out2.headers.connection).toBeUndefined();
    expect(out2.headers["content-type"]).toContain("text/event-stream");
    expect(out2.body).toContain(": connected\n\n");
    expect(out2.body).toContain(": keepalive\n\n");
    expect(out2.body).toContain("event: text_delta");
    expect(out2.body).toContain("event: done");

    db.close();
    await store.close();
  });

  it("bundles src/server/lambda.ts cleanly for node22 ESM without better-sqlite3 (<700 KB gzipped)", async () => {
    const result = await esbuild({
      entryPoints: ["src/server/lambda.ts"],
      bundle: true,
      platform: "node",
      target: "node22",
      format: "esm",
      mainFields: ["module", "main"],
      minify: true,
      sourcemap: false,
      write: false,
      external: ["better-sqlite3"],
      banner: {
        js: "import { createRequire as __skillingCreateRequire } from 'node:module'; const require = __skillingCreateRequire(import.meta.url);",
      },
    });

    expect(result.errors).toEqual([]);
    const bundled = result.outputFiles[0];
    expect(bundled).toBeDefined();
    if (!bundled) throw new Error("Expected bundled Lambda output file");
    expect(bundled.text).not.toContain("@astryxdesign");
    expect(bundled.text).not.toContain("from\"better-sqlite3\"");
    const gzippedBytes = gzipSync(bundled.contents).byteLength;
    expect(gzippedBytes).toBeLessThan(700 * 1024);
  });
});

describe("JSON extraction with embedded Markdown fences & prose", () => {
  const synthSchema = z.object({
    sectionTitle: z.string(),
    bodyMarkdown: z.string(),
  });

  it("preserves raw JSON when string fields contain embedded bash and json code fences", () => {
    const raw = JSON.stringify({
      sectionTitle: "Routing & default gateways",
      bodyMarkdown: [
        "Inspect routes first:",
        "",
        "```bash",
        "# View kernel routing table",
        "ip route show",
        "```",
        "",
        "Example structured output:",
        "",
        "```json",
        '{"metric": 100}',
        "```",
      ].join("\n"),
    });

    expect(extractJsonString(raw)).toBe(raw);
    const parsed = parseAndValidateJson(raw, synthSchema);
    expect(parsed.sectionTitle).toBe("Routing & default gateways");
    expect(parsed.bodyMarkdown).toContain("```bash\n# View kernel routing table\nip route show\n```");
    expect(parsed.bodyMarkdown).toContain('```json\n{"metric": 100}\n```');
  });

  it("unwraps outer json fence when inner markdown code fences exist inside string fields", () => {
    const inner = JSON.stringify({
      sectionTitle: "Socket inspection",
      bodyMarkdown: "Run:\n\n```bash\nss -tulnp\n```",
    });
    const wrapped = `\`\`\`json\n${inner}\n\`\`\``;

    const parsed = parseAndValidateJson(wrapped, synthSchema);
    expect(parsed.sectionTitle).toBe("Socket inspection");
    expect(parsed.bodyMarkdown).toContain("```bash\nss -tulnp\n```");
  });

  it("ignores bracketed citations in leading prose and trailing commentary after the JSON object", () => {
    const raw = [
      "Sure! Here is the synthesized section [1] with CLI commands:",
      '{"sectionTitle":"Bonding","bodyMarkdown":"Compare [active-backup] vs {802.3ad}:\\n```bash\\ncat /proc/net/bonding/bond0\\n```"}',
      "Let me know if you want another section.",
    ].join("\n");

    const parsed = parseAndValidateJson(raw, synthSchema);
    expect(parsed.sectionTitle).toBe("Bonding");
    expect(parsed.bodyMarkdown).toContain("Compare [active-backup] vs {802.3ad}");
  });

  it("repairs literal unescaped newlines and tabs inside JSON string values", () => {
    const rawWithLiteralControlChars =
      '{"sectionTitle":"DNS\tResolution","bodyMarkdown":"Line one\nLine two"}';

    const parsed = parseAndValidateJson(rawWithLiteralControlChars, synthSchema);
    expect(parsed.sectionTitle).toBe("DNS\tResolution");
    expect(parsed.bodyMarkdown).toBe("Line one\nLine two");
  });
});

describe("Provider model catalog discovery & /api/settings/models", () => {
  it("filters live Bedrock profiles to IAM-allowed ACTIVE us.* text profiles and serves OpenRouter catalog with caching", async () => {
    let openrouterFetches = 0;

    setModelCatalogTransportForTests({
      async listBedrockInferenceProfiles() {
        return [
          {
            inferenceProfileId: "us.amazon.ergo-1.0",
            inferenceProfileName: "US Amazon Ergo 1.0",
            status: "ACTIVE",
            models: [
              {
                modelArn:
                  "arn:aws:bedrock:us-east-1::foundation-model/amazon.ergo-1.0",
              },
            ],
          },
          {
            inferenceProfileId: "global.amazon.ergo-1.0",
            inferenceProfileName: "Global Amazon Ergo 1.0",
            status: "ACTIVE",
            models: [
              {
                modelArn:
                  "arn:aws:bedrock:us-east-1::foundation-model/amazon.ergo-1.0",
              },
            ],
          },
          {
            inferenceProfileId: "us.anthropic.claude-sonnet-4-6",
            inferenceProfileName: "US Anthropic Claude Sonnet 4.6",
            status: "ACTIVE",
            models: [
              {
                modelArn:
                  "arn:aws:bedrock:us-east-1::foundation-model/anthropic.claude-sonnet-4-6",
              },
            ],
          },
          {
            inferenceProfileId: "us.amazon.nova-pro-v1:0",
            inferenceProfileName: "US Nova Pro",
            status: "ACTIVE",
            models: [
              {
                modelArn:
                  "arn:aws:bedrock:us-east-1::foundation-model/amazon.nova-pro-v1:0",
              },
            ],
          },
          {
            inferenceProfileId: "us.deepseek.r1-v1:0",
            inferenceProfileName: "US DeepSeek-R1",
            status: "ACTIVE",
            models: [
              {
                modelArn:
                  "arn:aws:bedrock:us-east-1::foundation-model/deepseek.r1-v1:0",
              },
            ],
          },
          {
            inferenceProfileId: "global.anthropic.claude-sonnet-4-6",
            inferenceProfileName: "Global Anthropic Claude Sonnet 4.6",
            status: "ACTIVE",
          },
          {
            inferenceProfileId: "us.anthropic.claude-opus-4-6-v1",
            inferenceProfileName: "US Anthropic Claude Opus 4.6",
            status: "ACTIVE",
          },
          {
            inferenceProfileId: "us.meta.llama4-maverick-17b-instruct-v1:0",
            inferenceProfileName: "US Llama 4 Maverick 17B Instruct",
            status: "ACTIVE",
          },
          {
            inferenceProfileId: "us.amazon.nova-canvas-v1:0",
            inferenceProfileName: "US Nova Canvas",
            status: "ACTIVE",
          },
          {
            inferenceProfileId: "us.anthropic.claude-haiku-4-5-20251001-v1:0",
            inferenceProfileName: "US Inactive Haiku",
            status: "INACTIVE",
          },
        ];
      },
      async fetchJson(url) {
        if (url === "https://openrouter.ai/api/v1/models") {
          openrouterFetches += 1;
          return {
            ok: true,
            status: 200,
            data: {
              data: [
                {
                  id: "anthropic/claude-sonnet-4.6",
                  name: "Anthropic: Claude Sonnet 4.6",
                  context_length: 200000,
                  architecture: { output_modalities: ["text"] },
                  pricing: { prompt: "0.000003", completion: "0.000015" },
                },
                {
                  id: "deepseek/deepseek-r1:free",
                  name: "DeepSeek: R1",
                  context_length: 163840,
                  architecture: { modality: "text->text" },
                  pricing: { prompt: "0", completion: "0" },
                },
                {
                  id: "black-forest-labs/flux.2-pro",
                  name: "FLUX Image Gen",
                  context_length: 4096,
                  architecture: {
                    modality: "text->image",
                    output_modalities: ["image"],
                  },
                  pricing: { prompt: "0", completion: "0" },
                },
              ],
            },
          };
        }
        return { ok: false, status: 500, data: null };
      },
    });

    const store = await openSqliteDataStore(":memory:");
    const server = createAppServer({
      store,
      env: {
        SKILLING_CLOUD_MODE: "false",
        AWS_REGION: "us-east-1",
      },
    });
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", () => resolve())
    );
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    try {
      const bedrockRes = await fetch(`${baseUrl}/api/settings/models?provider=bedrock`);
      expect(bedrockRes.status).toBe(200);
      const bedrockJson = (await bedrockRes.json()) as {
        source: string;
        models: Array<{ id: string }>;
      };
      expect(bedrockJson.source).toBe("live");
      const bedrockIds = bedrockJson.models.map((m) => m.id);
      expect(bedrockIds).toEqual([
        "us.amazon.ergo-1.0",
        "us.anthropic.claude-sonnet-4-6",
        "us.amazon.nova-pro-v1:0",
        "us.deepseek.r1-v1:0",
      ]);

      const openrouterRes = await fetch(
        `${baseUrl}/api/settings/models?provider=openrouter`
      );
      expect(openrouterRes.status).toBe(200);
      const openrouterJson = (await openrouterRes.json()) as {
        source: string;
        models: Array<{
          id: string;
          label: string;
          description?: string;
          isFree?: boolean;
        }>;
      };
      expect(openrouterJson.source).toBe("live");
      expect(openrouterJson.models.map((m) => m.id)).toEqual([
        "anthropic/claude-sonnet-4.6",
        "deepseek/deepseek-r1:free",
      ]);
      expect(openrouterJson.models[0]?.description).toContain("200k ctx");
      expect(openrouterJson.models[0]?.description).toContain("$3/$15 per 1M");
      expect(openrouterJson.models[1]?.isFree).toBe(true);
      expect(openrouterJson.models[1]?.label).toContain("(Free)");

      // Cached hit avoids second upstream call; refresh=1 bypasses cache
      await fetch(`${baseUrl}/api/settings/models?provider=openrouter`);
      expect(openrouterFetches).toBe(1);
      await fetch(`${baseUrl}/api/settings/models?provider=openrouter&refresh=1`);
      expect(openrouterFetches).toBe(2);

      // Upstream discovery failure falls back gracefully to curated catalog
      const fallbackRes = await fetch(
        `${baseUrl}/api/settings/models?provider=openai_compatible&baseUrl=${encodeURIComponent("http://localhost:11434/v1")}`
      );
      expect(fallbackRes.status).toBe(200);
      const fallbackJson = (await fallbackRes.json()) as {
        source: string;
        warning?: string | null;
        models: Array<{ id: string }>;
      };
      expect(fallbackJson.source).toBe("curated");
      expect(fallbackJson.warning).toBeTruthy();
      expect(fallbackJson.models.some((m) => m.id === "llama3.2")).toBe(true);
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.close((e) => (e ? reject(e) : resolve()))
      );
      await store.close();
    }
  });

  it("blocks unallowed openai_compatible baseUrl on /api/settings/models in cloud mode", async () => {
    setSsmClientForTests({
      async send() {
        return { Parameters: [] };
      },
    });
    const store = await openSqliteDataStore(":memory:");
    const server = createAppServer({
      store,
      env: {
        SKILLING_CLOUD_MODE: "true",
        SKILLING_AUTH_MODE: "none",
      },
    });
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", () => resolve())
    );
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    try {
      const blocked = await fetch(
        `${baseUrl}/api/settings/models?provider=openai_compatible&baseUrl=${encodeURIComponent("https://169.254.169.254/v1")}`
      );
      expect(blocked.status).toBe(400);
      const body = (await blocked.json()) as { error: { code: string } };
      expect(body.error.code).toBe("UNALLOWED_BASE_URL");
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.close((e) => (e ? reject(e) : resolve()))
      );
      await store.close();
    }
  });
});
