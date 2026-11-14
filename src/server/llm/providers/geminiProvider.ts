import { GoogleGenAI } from "@google/genai";
import type { z } from "zod";
import { parseAndValidateJson } from "../jsonUtils.js";
import type {
  ProviderAdapter,
  ProviderPromptRequest,
  ResolvedLLMConfig,
} from "../types.js";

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
    if (!config.apiKey) {
      throw new Error("Missing Gemini API key.");
    }
    const ai = new GoogleGenAI({ apiKey: config.apiKey });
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
    schema: z.ZodType<T>
  ): Promise<T> {
    if (!config.apiKey) {
      throw new Error("Missing Gemini API key.");
    }
    const ai = new GoogleGenAI({ apiKey: config.apiKey });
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
    if (!config.apiKey) {
      throw new Error("Missing Gemini API key.");
    }
    const ai = new GoogleGenAI({ apiKey: config.apiKey });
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
