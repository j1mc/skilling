import OpenAI from "openai";
import type { z } from "zod";
import { isLocalOpenAICompatibleUrl } from "../../settings/settingsRepo.js";
import { validateCloudOpenAIBaseUrl } from "../../settings/urlAllowlist.js";
import { parseAndValidateJson } from "../jsonUtils.js";
import type {
  ProviderAdapter,
  ProviderPromptRequest,
  ResolvedLLMConfig,
} from "../types.js";
import { getOrCreatePooledClient } from "./clientPool.js";

function buildClient(config: ResolvedLLMConfig): OpenAI {
  const cloudMode = config.cloudMode === true || process.env.SKILLING_CLOUD_MODE === "true";
  let effectiveBaseUrl = config.baseUrl;
  if (cloudMode) {
    effectiveBaseUrl = validateCloudOpenAIBaseUrl(config.baseUrl, {
      allowedUrls: config.allowedOpenaiBaseUrls,
      extraAllowedEnv: process.env.OPENAI_ALLOWED_HOSTS,
    });
  }

  const isLocal = !cloudMode && isLocalOpenAICompatibleUrl(effectiveBaseUrl);
  const apiKey = config.apiKey?.trim() || (isLocal ? "ollama" : "");
  if (!apiKey) {
    throw new Error("Missing API key for OpenAI-compatible provider.");
  }

  return getOrCreatePooledClient(
    ["openai_compatible", effectiveBaseUrl, apiKey],
    () =>
      new OpenAI({
        apiKey,
        baseURL: effectiveBaseUrl,
      })
  );
}

function toOpenAIMessages(
  request: ProviderPromptRequest
): Array<{ role: "system" | "user" | "assistant"; content: string }> {
  return [
    { role: "system", content: request.systemPrompt },
    ...request.messages.map((msg) => ({
      role: msg.role,
      content: msg.content,
    })),
  ];
}

export const openaiCompatibleProvider: ProviderAdapter = {
  async *streamText(config: ResolvedLLMConfig, request: ProviderPromptRequest) {
    const client = buildClient(config);
    const stream = await client.chat.completions.create(
      {
        model: config.model,
        messages: toOpenAIMessages(request),
        temperature: request.temperature,
        max_tokens: request.maxTokens,
        stream: true,
      },
      { signal: request.signal }
    );

    for await (const chunk of stream) {
      const delta = chunk.choices[0]?.delta?.content;
      if (delta) {
        yield delta;
      }
    }
  },

  async generateJson<T>(
    config: ResolvedLLMConfig,
    request: ProviderPromptRequest,
    schema: z.ZodType<T>
  ): Promise<T> {
    const client = buildClient(config);
    const response = await client.chat.completions.create(
      {
        model: config.model,
        messages: [
          {
            role: "system",
            content: `${request.systemPrompt}\nRespond ONLY with valid JSON.`,
          },
          ...request.messages.map((msg) => ({
            role: msg.role,
            content: msg.content,
          })),
        ],
        temperature: request.temperature ?? 0.2,
        max_tokens: request.maxTokens,
      },
      { signal: request.signal }
    );

    const text = response.choices[0]?.message?.content ?? "";
    return parseAndValidateJson(text, schema);
  },

  async ping(config: ResolvedLLMConfig): Promise<{ model: string }> {
    const client = buildClient(config);
    await client.chat.completions.create(
      {
        model: config.model,
        messages: [{ role: "user", content: "Reply with OK." }],
        max_tokens: 8,
        temperature: 0,
      },
      { signal: AbortSignal.timeout(15000) }
    );
    return { model: config.model };
  },
};
