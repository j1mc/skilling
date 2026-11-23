import Anthropic from "@anthropic-ai/sdk";
import type { z } from "zod";
import { parseAndValidateJson } from "../jsonUtils.js";
import type {
  ProviderAdapter,
  ProviderPromptRequest,
  ResolvedLLMConfig,
} from "../types.js";
import { getOrCreatePooledClient } from "./clientPool.js";

function getAnthropicClient(config: ResolvedLLMConfig): Anthropic {
  if (!config.apiKey) {
    throw new Error("Missing Anthropic API key.");
  }
  const apiKey = config.apiKey;
  return getOrCreatePooledClient(
    ["anthropic", apiKey],
    () => new Anthropic({ apiKey })
  );
}

function toAnthropicMessages(
  messages: ProviderPromptRequest["messages"]
): Array<{ role: "user" | "assistant"; content: string }> {
  return messages.map((msg) => ({
    role: msg.role,
    content: msg.content,
  }));
}

export const anthropicProvider: ProviderAdapter = {
  async *streamText(config: ResolvedLLMConfig, request: ProviderPromptRequest) {
    const client = getAnthropicClient(config);
    const stream = await client.messages.create(
      {
        model: config.model,
        max_tokens: request.maxTokens ?? 2048,
        system: request.systemPrompt,
        messages: toAnthropicMessages(request.messages),
        stream: true,
      },
      { signal: request.signal }
    );

    for await (const event of stream) {
      if (
        event.type === "content_block_delta" &&
        event.delta.type === "text_delta"
      ) {
        yield event.delta.text;
      }
    }
  },

  async generateJson<T>(
    config: ResolvedLLMConfig,
    request: ProviderPromptRequest,
    schema: z.ZodType<T, z.ZodTypeDef, unknown>
  ): Promise<T> {
    const client = getAnthropicClient(config);
    const response = await client.messages.create(
      {
        model: config.model,
        max_tokens: request.maxTokens ?? 4096,
        system: `${request.systemPrompt}\nReturn ONLY valid JSON with no surrounding prose.`,
        messages: toAnthropicMessages(request.messages),
      },
      { signal: request.signal }
    );

    const text = response.content
      .filter((block) => block.type === "text")
      .map((block) => block.text)
      .join("");
    return parseAndValidateJson(text, schema);
  },

  async ping(config: ResolvedLLMConfig): Promise<{ model: string }> {
    const client = getAnthropicClient(config);
    await client.messages.create(
      {
        model: config.model,
        max_tokens: 8,
        messages: [{ role: "user", content: "Reply with OK." }],
      },
      { signal: AbortSignal.timeout(15000) }
    );
    return { model: config.model };
  },
};
