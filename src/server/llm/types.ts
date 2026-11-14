import type { z } from "zod";
import type {
  CardType,
  LLMProviderId,
  TestLLMResult,
  TutorPhase,
} from "../../shared/contracts.js";

export interface ResolvedLLMConfig {
  provider: LLMProviderId;
  model: string;
  baseUrl: string;
  apiKey?: string;
}

export interface ChatTurnMessage {
  role: "user" | "assistant" | "system";
  content: string;
}

export interface SocraticTurnInput {
  topicTitle: string;
  topicDescription: string;
  targetLevel: 4 | 5;
  tutorPhase: TutorPhase;
  difficultyBias: number;
  subskills: Array<{
    id: string;
    title: string;
    level: number;
    independentChecks: number;
    unpromptedRecallPassed: boolean;
  }>;
  openMisconceptions: Array<{
    subskillId: string;
    description: string;
  }>;
  history: ChatTurnMessage[];
  userMessage: string;
  configOverride?: ResolvedLLMConfig;
}

export type SocraticStreamEvent =
  | { type: "text_delta"; delta: string }
  | {
      type: "state_patch";
      tutorPhase?: TutorPhase;
      currentSubskillId?: string;
      difficultyBias?: number;
      subskills?: Array<{ id?: string; title: string; level: number }>;
      misconceptions?: Array<{ subskillTitle: string; description: string; resolved?: boolean }>;
    }
  | { type: "done"; fullText: string };

export interface FlashcardExtractionInput {
  topicTitle: string;
  subskills: Array<{ id: string; title: string }>;
  transcript: ChatTurnMessage[];
  existingFronts: string[];
  configOverride?: ResolvedLLMConfig;
}

export interface CandidateFlashcard {
  subskillId: string;
  cardType: CardType;
  front: string;
  back: string;
}

export interface KnowledgeSynthesisInput {
  topicTitle: string;
  subskillTitle: string;
  existingOverviewMarkdown: string;
  existingSectionMarkdown: string;
  existingPitfallsMarkdown: string;
  userEdited: boolean;
  graduatedCards: Array<{
    id: string;
    cardType: CardType;
    front: string;
    back: string;
  }>;
  resolvedMisconceptions: string[];
  sessionExcerpts: string[];
  configOverride?: ResolvedLLMConfig;
}

export interface SynthesisResult {
  sectionTitle: string;
  bodyMarkdown: string;
  pitfallsMarkdown: string;
  overviewDeltaMarkdown: string;
  changeSummary: string;
}

export interface ProviderPromptRequest {
  systemPrompt: string;
  messages: Array<{ role: "user" | "assistant"; content: string }>;
  maxTokens?: number;
  temperature?: number;
  signal?: AbortSignal;
}

export interface ProviderAdapter {
  streamText(
    config: ResolvedLLMConfig,
    request: ProviderPromptRequest
  ): AsyncIterable<string>;
  generateJson<T>(
    config: ResolvedLLMConfig,
    request: ProviderPromptRequest,
    schema: z.ZodType<T>
  ): Promise<T>;
  ping(config: ResolvedLLMConfig): Promise<{ model: string }>;
}

export interface LLMService {
  streamSocraticTurn(input: SocraticTurnInput): AsyncIterable<SocraticStreamEvent>;
  extractFlashcardsFromSession(
    input: FlashcardExtractionInput
  ): Promise<CandidateFlashcard[]>;
  synthesizeSubskillSection(
    input: KnowledgeSynthesisInput
  ): Promise<SynthesisResult>;
  testConnection(config: ResolvedLLMConfig): Promise<TestLLMResult>;
}
