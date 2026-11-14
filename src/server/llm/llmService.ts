import { z } from "zod";
import {
  CardTypeSchema,
  type LLMProviderId,
  type TestLLMResult,
} from "../../shared/contracts.js";
import { isProviderConfigured } from "../settings/settingsRepo.js";
import { formatProviderError } from "./jsonUtils.js";
import { anthropicProvider } from "./providers/anthropicProvider.js";
import { geminiProvider } from "./providers/geminiProvider.js";
import { openaiCompatibleProvider } from "./providers/openaiCompatibleProvider.js";
import type {
  CandidateFlashcard,
  FlashcardExtractionInput,
  KnowledgeSynthesisInput,
  LLMService,
  ProviderAdapter,
  ResolvedLLMConfig,
  SocraticStreamEvent,
  SocraticTurnInput,
  SynthesisResult,
} from "./types.js";

const PROVIDERS: Record<LLMProviderId, ProviderAdapter> = {
  gemini: geminiProvider,
  anthropic: anthropicProvider,
  openai_compatible: openaiCompatibleProvider,
};

const CandidateFlashcardsEnvelopeSchema = z.object({
  cards: z.array(
    z.object({
      subskillId: z.string(),
      cardType: CardTypeSchema,
      front: z.string().min(1),
      back: z.string().min(1),
    })
  ),
});

const SynthesisResultSchema = z.object({
  sectionTitle: z.string().min(1),
  bodyMarkdown: z.string().min(1),
  pitfallsMarkdown: z.string(),
  overviewDeltaMarkdown: z.string(),
  changeSummary: z.string().min(1),
});

export function createLLMService(
  resolveConfig: () => ResolvedLLMConfig
): LLMService {
  return {
    async *streamSocraticTurn(
      input: SocraticTurnInput
    ): AsyncIterable<SocraticStreamEvent> {
      const config = input.configOverride ?? resolveConfig();
      const adapter = PROVIDERS[config.provider];

      const systemPrompt = [
        `You are a strict Socratic tutor guiding a learner on "${input.topicTitle}".`,
        `Current phase: ${input.tutorPhase}. Target mastery: ${input.targetLevel}/5.`,
        "Ask strictly one question at a time and stop after the question.",
      ].join("\n");

      const messages: Array<{ role: "user" | "assistant"; content: string }> = [
        ...input.history
          .filter(
            (m): m is { role: "user" | "assistant"; content: string } =>
              m.role === "user" || m.role === "assistant"
          ),
        { role: "user", content: input.userMessage },
      ];

      let fullText = "";
      for await (const delta of adapter.streamText(config, {
        systemPrompt,
        messages,
      })) {
        fullText += delta;
        yield { type: "text_delta", delta };
      }
      yield { type: "done", fullText };
    },

    async extractFlashcardsFromSession(
      input: FlashcardExtractionInput
    ): Promise<CandidateFlashcard[]> {
      const config = input.configOverride ?? resolveConfig();
      const adapter = PROVIDERS[config.provider];

      const systemPrompt = [
        `Extract concise, non-duplicate spaced-repetition flashcards for "${input.topicTitle}".`,
        "Map each card to one of the provided subskillId values.",
        'Return JSON: {"cards":[{"subskillId":"...","cardType":"concept|why_reasoning|prediction|misconception_trap|practical","front":"...","back":"..."}]}',
      ].join("\n");

      const userPayload = JSON.stringify({
        subskills: input.subskills,
        existingFronts: input.existingFronts,
        transcript: input.transcript,
      });

      const result = await adapter.generateJson(
        config,
        {
          systemPrompt,
          messages: [{ role: "user", content: userPayload }],
        },
        CandidateFlashcardsEnvelopeSchema
      );
      return result.cards;
    },

    async synthesizeSubskillSection(
      input: KnowledgeSynthesisInput
    ): Promise<SynthesisResult> {
      const config = input.configOverride ?? resolveConfig();
      const adapter = PROVIDERS[config.provider];

      const systemPrompt = [
        `Synthesize mastered knowledge for subskill "${input.subskillTitle}" under topic "${input.topicTitle}".`,
        input.userEdited
          ? "The existing section was edited by the user; preserve their custom prose and callouts while merging new mastered facts."
          : "Produce clean, well-structured Markdown.",
        'Return JSON: {"sectionTitle":"...","bodyMarkdown":"...","pitfallsMarkdown":"...","overviewDeltaMarkdown":"...","changeSummary":"..."}',
      ].join("\n");

      const result = await adapter.generateJson(
        config,
        {
          systemPrompt,
          messages: [{ role: "user", content: JSON.stringify(input) }],
        },
        SynthesisResultSchema
      );
      return result;
    },

    async testConnection(config: ResolvedLLMConfig): Promise<TestLLMResult> {
      if (!isProviderConfigured(config)) {
        return {
          ok: false,
          provider: config.provider,
          model: config.model,
          latencyMs: 0,
          message: `Missing API key for ${config.provider}. Add an API key or use a local endpoint (e.g. http://localhost:11434/v1).`,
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
