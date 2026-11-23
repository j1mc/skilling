import { GoogleGenAI } from "@google/genai";
import type { z } from "zod";
import { parseAndValidateJson } from "../jsonUtils.js";
import type {
  ProviderAdapter,
  ProviderPromptRequest,
  ResolvedLLMConfig,
} from "../types.js";
import { getOrCreatePooledClient } from "./clientPool.js";

function getGeminiClient(config: ResolvedLLMConfig): GoogleGenAI {
  if (!config.apiKey) {
    throw new Error("Missing Gemini API key.");
  }
  const apiKey = config.apiKey;
  return getOrCreatePooledClient(["gemini", apiKey], () => new GoogleGenAI({ apiKey }));
}

function toGeminiContents(
  messages: ProviderPromptRequest["messages"]
): Array<{ role: "user" | "model"; parts: Array<{ text: string }> }> {
  return messages.map((msg) => ({
    role: msg.role === "assistant" ? "model" : "user",
    parts: [{ text: msg.content }],
  }));
}

export const geminiProvider: ProviderAdapter = {
  async *streamText(config: ResolvedLLMConfig, request: ProviderPromptRequest) {
    const ai = getGeminiClient(config);
    const stream = await ai.models.generateContentStream({
      model: config.model,
      contents: toGeminiContents(request.messages),
      config: {
        systemInstruction: request.systemPrompt,
        temperature: request.temperature,
        maxOutputTokens: request.maxTokens,
        abortSignal: request.signal,
      },
    });

    for await (const chunk of stream) {
      if (chunk.text) {
        yield chunk.text;
      }
    }
  },

  async generateJson<T>(
    config: ResolvedLLMConfig,
    request: ProviderPromptRequest,
    schema: z.ZodType<T, z.ZodTypeDef, unknown>
  ): Promise<T> {
    const ai = getGeminiClient(config);
    const response = await ai.models.generateContent({
      model: config.model,
      contents: toGeminiContents(request.messages),
      config: {
        systemInstruction: `${request.systemPrompt}\nReturn valid JSON only.`,
        responseMimeType: "application/json",
        temperature: request.temperature ?? 0.2,
        maxOutputTokens: request.maxTokens,
        abortSignal: request.signal,
      },
    });

    const text = response.text ?? "";
    return parseAndValidateJson(text, schema);
  },

  async ping(config: ResolvedLLMConfig): Promise<{ model: string }> {
    const ai = getGeminiClient(config);
    await ai.models.generateContent({
      model: config.model,
      contents: "Reply with OK.",
      config: {
        maxOutputTokens: 8,
        temperature: 0,
        abortSignal: AbortSignal.timeout(15000),
      },
    });
    return { model: config.model };
  },
};
