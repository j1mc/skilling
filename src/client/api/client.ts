import type {
  CloseSessionInput,
  CloseSessionResult,
  CohortSummary,
  CommitSessionCardsInput,
  CreateCustomKbSectionInput,
  CreateManualCardInput,
  CreateTopicInput,
  FlashcardDto,
  KbArticleDetail,
  KbArticleSummary,
  KbRevisionDto,
  KbSearchHitDto,
  LearnIntakeInput,
  LearnIntakeResult,
  LLMProviderId,
  ProviderModelsResponse,
  PublicSettings,
  RetentionPreset,
  ReviewCardInput,
  ReviewCardResult,
  SessionDto,
  TestLLMInput,
  TestLLMResult,
  TopicDetail,
  TopicSummary,
  TutorPhase,
  UpdateCardInput,
  UpdateKbOverviewInput,
  UpdateKbSectionInput,
  UpdateSettingsInput,
  UpdateTopicInput,
  WorkspaceOverview,
} from "../../shared/contracts.js";
import {
  type CognitoAuthDeps,
  type CognitoAuthEnvLike,
  getValidAccessToken,
  isCognitoAuthEnabled,
  notifyAuthExpired,
} from "../auth/cognitoAuth.js";

export const EMPTY_SHA256 =
  "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

const DEFAULT_SSE_TURN_TIMEOUT_MS = 120_000;
const BODY_HASH_METHODS = new Set(["POST", "PUT", "PATCH"]);

export class ApiError extends Error {
  readonly status: number;
  readonly code?: string;

  constructor(status: number, code: string | undefined, message: string) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
  }
}

export interface StartSessionResponse {
  session: SessionDto;
}

export interface SendSocraticMessageInput {
  content: string;
  subskillId?: string | null;
}

export type ClientSocraticStreamEvent =
  | { type: "text_delta"; delta: string }
  | {
      type: "state_patch";
      tutorPhase?: TutorPhase;
      currentSubskillId?: string;
      difficultyBias?: number;
      subskills?: Array<{ id?: string; title: string; level: number }>;
      subskillCheck?: {
        subskillId: string;
        passed: boolean;
        checkType: "unprompted_recall" | "guided" | "adversarial" | "interleaved";
        newLevel: number;
      };
      misconceptions?: Array<{
        subskillId?: string;
        subskillTitle?: string;
        description: string;
        resolved?: boolean;
      }>;
    }
  | {
      type: "done";
      fullText: string;
      messageId?: string;
      topicDetail?: TopicDetail | null;
    };

export interface StreamSocraticOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
}

export interface ApiClientOptions extends CognitoAuthDeps {
  baseUrl?: string;
  originVerifySecret?: string;
  env?: CognitoAuthEnvLike & { VITE_ORIGIN_VERIFY_SECRET?: string };
}

/**
 * Computes lowercase hex SHA-256 of the request body via Web Crypto so
 * CloudFront Function URL OAC SigV4 accepts streamed POST/PUT/PATCH payloads.
 */
export async function sha256Hex(payload: string): Promise<string> {
  if (!payload) {
    return EMPTY_SHA256;
  }
  const bytes = new TextEncoder().encode(payload);
  const digest = await globalThis.crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), (b) =>
    b.toString(16).padStart(2, "0")
  ).join("");
}

function readOriginVerifySecret(
  options: ApiClientOptions
): string | undefined {
  if (options.originVerifySecret?.trim()) {
    return options.originVerifySecret.trim();
  }
  const fromOverride = options.env?.VITE_ORIGIN_VERIFY_SECRET?.trim();
  if (fromOverride) {
    return fromOverride;
  }
  if (typeof import.meta !== "undefined" && import.meta.env) {
    return import.meta.env.VITE_ORIGIN_VERIFY_SECRET?.trim() || undefined;
  }
  return undefined;
}

function resolveApiUrl(baseUrl: string | undefined, path: string): string {
  if (!baseUrl) {
    return path;
  }
  return `${baseUrl.replace(/\/+$/, "")}${path}`;
}

function normalizeHeaders(input?: HeadersInit): Record<string, string> {
  const out: Record<string, string> = {};
  if (!input) return out;
  if (input instanceof Headers) {
    input.forEach((value, key) => {
      out[key] = value;
    });
    return out;
  }
  if (Array.isArray(input)) {
    for (const [key, value] of input) {
      out[key] = value;
    }
    return out;
  }
  for (const [key, value] of Object.entries(input)) {
    if (typeof value === "string") {
      out[key] = value;
    }
  }
  return out;
}

async function parseErrorResponse(response: Response): Promise<ApiError> {
  const payload = (await response.json().catch(() => ({}))) as {
    error?: { code?: string; message?: string };
  };
  return new ApiError(
    response.status,
    payload.error?.code,
    payload.error?.message || `Request failed (${response.status})`
  );
}

interface ParsedSseBlock {
  event: string;
  data: string;
}

function parseSseBlock(rawBlock: string): ParsedSseBlock | null {
  const lines = rawBlock.split(/\r?\n/);
  let eventName = "message";
  const dataLines: string[] = [];

  for (const line of lines) {
    if (!line || line.startsWith(":")) {
      continue;
    }
    if (line.startsWith("event:")) {
      const value = line.slice(6);
      eventName = (value.startsWith(" ") ? value.slice(1) : value).trim();
      continue;
    }
    if (line.startsWith("data:")) {
      const rawData = line.slice(5);
      dataLines.push(rawData.startsWith(" ") ? rawData.slice(1) : rawData);
    }
  }

  if (dataLines.length === 0) {
    return null;
  }
  return {
    event: eventName,
    data: dataLines.join("\n"),
  };
}

function mapParsedSseEvent(
  block: ParsedSseBlock
): ClientSocraticStreamEvent | null {
  const parsed = JSON.parse(block.data) as Record<string, unknown>;
  if (block.event === "text_delta") {
    return {
      type: "text_delta",
      delta: typeof parsed.delta === "string" ? parsed.delta : "",
    };
  }
  if (block.event === "state_patch") {
    return {
      ...(parsed as Omit<
        Extract<ClientSocraticStreamEvent, { type: "state_patch" }>,
        "type"
      >),
      type: "state_patch",
    };
  }
  if (block.event === "done") {
    return {
      type: "done",
      fullText: typeof parsed.fullText === "string" ? parsed.fullText : "",
      messageId:
        typeof parsed.messageId === "string" ? parsed.messageId : undefined,
      topicDetail:
        parsed.topicDetail && typeof parsed.topicDetail === "object"
          ? (parsed.topicDetail as TopicDetail)
          : undefined,
    };
  }
  if (block.event === "error") {
    throw new ApiError(
      500,
      typeof parsed.code === "string" ? parsed.code : "LLM_STREAM_ERROR",
      typeof parsed.message === "string"
        ? parsed.message
        : "Streaming turn failed"
    );
  }
  return null;
}

function extractFilenameFromDisposition(
  header: string | null,
  fallback: string
): string {
  if (!header) return fallback;
  const match = /filename="([^"]+)"/i.exec(header);
  return match?.[1] || fallback;
}

export function createApiClient(options: ApiClientOptions = {}) {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
  const originVerifySecret = readOriginVerifySecret(options);

  async function buildSignedRequest(
    init: RequestInit | undefined,
    forceRefresh: boolean
  ): Promise<{
    method: string;
    headers: Record<string, string>;
    body?: BodyInit | null;
  }> {
    const method = (init?.method ?? "GET").toUpperCase();
    const headers = normalizeHeaders(init?.headers);

    if (originVerifySecret) {
      headers["x-origin-verify"] = originVerifySecret;
    }

    if (isCognitoAuthEnabled(options.env)) {
      const token = await getValidAccessToken({
        ...options,
        fetchImpl,
        forceRefresh,
      });
      if (!token) {
        notifyAuthExpired(options.storage);
        throw new ApiError(401, "UNAUTHORIZED", "Authentication required");
      }
      headers.Authorization = `Bearer ${token}`;
      headers["X-Skilling-Authorization"] = `Bearer ${token}`;
    }

    let body = init?.body;
    if (BODY_HASH_METHODS.has(method)) {
      const serialized =
        body === undefined || body === null
          ? "{}"
          : typeof body === "string"
            ? body
            : String(body);
      body = serialized;
      if (!Object.keys(headers).some((k) => k.toLowerCase() === "content-type")) {
        headers["Content-Type"] = "application/json";
      }
      headers["x-amz-content-sha256"] = await sha256Hex(serialized);
    }

    return { method, headers, body };
  }

  async function executeWithAuthRetry(
    path: string,
    init?: RequestInit
  ): Promise<Response> {
    const url = resolveApiUrl(options.baseUrl, path);
    const cognitoEnabled = isCognitoAuthEnabled(options.env);

    const firstPrepared = await buildSignedRequest(init, false);
    const firstResponse = await fetchImpl(url, {
      ...init,
      method: firstPrepared.method,
      headers: firstPrepared.headers,
      body: firstPrepared.body,
    });

    if (firstResponse.status === 401 && cognitoEnabled) {
      const refreshed = await getValidAccessToken({
        ...options,
        fetchImpl,
        forceRefresh: true,
      });
      if (!refreshed) {
        notifyAuthExpired(options.storage);
        return firstResponse;
      }
      const retryPrepared = await buildSignedRequest(init, false);
      const retryResponse = await fetchImpl(url, {
        ...init,
        method: retryPrepared.method,
        headers: retryPrepared.headers,
        body: retryPrepared.body,
      });
      if (retryResponse.status === 401) {
        notifyAuthExpired(options.storage);
      }
      return retryResponse;
    }

    return firstResponse;
  }

  async function requestJson<T>(path: string, init?: RequestInit): Promise<T> {
    const response = await executeWithAuthRetry(path, init);
    if (!response.ok) {
      throw await parseErrorResponse(response);
    }
    return (await response.json()) as T;
  }

  async function* streamSocraticTurn(
    sessionId: string,
    input: SendSocraticMessageInput,
    streamOptions: StreamSocraticOptions = {}
  ): AsyncIterable<ClientSocraticStreamEvent> {
    const controller = new AbortController();
    const timeoutMs = streamOptions.timeoutMs ?? DEFAULT_SSE_TURN_TIMEOUT_MS;
    const timeoutId = setTimeout(() => {
      controller.abort(
        new ApiError(504, "SSE_TIMEOUT", "Streaming turn timed out")
      );
    }, timeoutMs);

    const forwardAbort = () => {
      controller.abort(streamOptions.signal?.reason);
    };
    if (streamOptions.signal) {
      if (streamOptions.signal.aborted) {
        clearTimeout(timeoutId);
        controller.abort(streamOptions.signal.reason);
      } else {
        streamOptions.signal.addEventListener("abort", forwardAbort, {
          once: true,
        });
      }
    }

    let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
    try {
      const response = await executeWithAuthRetry(
        `/api/sessions/${encodeURIComponent(sessionId)}/messages`,
        {
          method: "POST",
          headers: {
            Accept: "text/event-stream",
            "Content-Type": "application/json",
          },
          body: JSON.stringify(input),
          signal: controller.signal,
        }
      );

      if (!response.ok) {
        throw await parseErrorResponse(response);
      }
      if (!response.body) {
        throw new ApiError(
          502,
          "EMPTY_STREAM",
          "Streaming response body was empty"
        );
      }

      reader = response.body.getReader();
      const decoder = new TextDecoder("utf-8");
      let buffer = "";

      while (true) {
        const { done, value } = await reader.read();
        if (done) {
          buffer += decoder.decode();
          break;
        }
        buffer += decoder.decode(value, { stream: true });

        const boundaryRegex = /\r?\n\r?\n/;
        let match = boundaryRegex.exec(buffer);
        while (match) {
          const rawBlock = buffer.slice(0, match.index);
          buffer = buffer.slice(match.index + match[0].length);
          const block = parseSseBlock(rawBlock);
          if (block) {
            const event = mapParsedSseEvent(block);
            if (event) {
              yield event;
            }
          }
          match = boundaryRegex.exec(buffer);
        }
      }

      const trailing = buffer.trim();
      if (trailing) {
        const block = parseSseBlock(trailing);
        if (block) {
          const event = mapParsedSseEvent(block);
          if (event) {
            yield event;
          }
        }
      }
    } finally {
      clearTimeout(timeoutId);
      if (streamOptions.signal) {
        streamOptions.signal.removeEventListener("abort", forwardAbort);
      }
      if (reader) {
        await reader.cancel().catch(() => {});
      }
    }
  }

  return {
    getOverview(): Promise<WorkspaceOverview> {
      return requestJson<WorkspaceOverview>("/api/overview");
    },
    submitLearnIntake(input: LearnIntakeInput): Promise<LearnIntakeResult> {
      return requestJson<LearnIntakeResult>("/api/learn/intake", {
        method: "POST",
        body: JSON.stringify(input),
      });
    },
    listTopics(): Promise<{ topics: TopicSummary[] }> {
      return requestJson<{ topics: TopicSummary[] }>("/api/topics");
    },
    getTopicDetail(topicId: string): Promise<TopicDetail> {
      return requestJson<TopicDetail>(
        `/api/topics/${encodeURIComponent(topicId)}`
      );
    },
    createTopic(input: CreateTopicInput): Promise<{ topic: TopicSummary }> {
      return requestJson<{ topic: TopicSummary }>("/api/topics", {
        method: "POST",
        body: JSON.stringify(input),
      });
    },
    updateTopic(
      topicId: string,
      input: UpdateTopicInput
    ): Promise<TopicDetail> {
      return requestJson<TopicDetail>(
        `/api/topics/${encodeURIComponent(topicId)}`,
        {
          method: "PATCH",
          body: JSON.stringify(input),
        }
      );
    },
    deleteTopic(topicId: string): Promise<{ deleted: boolean }> {
      return requestJson<{ deleted: boolean }>(
        `/api/topics/${encodeURIComponent(topicId)}`,
        {
          method: "DELETE",
        }
      );
    },
    startTopicSession(
      topicId: string,
      focusSubskillId?: string | null
    ): Promise<StartSessionResponse> {
      return requestJson<StartSessionResponse>(
        `/api/topics/${encodeURIComponent(topicId)}/sessions`,
        {
          method: "POST",
          body:
            focusSubskillId !== undefined
              ? JSON.stringify({ focusSubskillId })
              : undefined,
        }
      );
    },
    streamSocraticTurn,
    closeSession(
      sessionId: string,
      input?: CloseSessionInput
    ): Promise<CloseSessionResult> {
      return requestJson<CloseSessionResult>(
        `/api/sessions/${encodeURIComponent(sessionId)}/close`,
        {
          method: "POST",
          body: JSON.stringify(input ?? {}),
        }
      );
    },
    commitSessionCards(
      sessionId: string,
      input: CommitSessionCardsInput
    ): Promise<{ session: SessionDto; committedCards: FlashcardDto[] }> {
      return requestJson<{
        session: SessionDto;
        committedCards: FlashcardDto[];
      }>(`/api/sessions/${encodeURIComponent(sessionId)}/cards/commit`, {
        method: "POST",
        body: JSON.stringify(input),
      });
    },
    listCards(params?: {
      topicId?: string;
      subskillId?: string;
      status?: string;
      state?: string;
      q?: string;
    }): Promise<{ cards: FlashcardDto[] }> {
      const qs = new URLSearchParams();
      if (params?.topicId) qs.set("topicId", params.topicId);
      if (params?.subskillId) qs.set("subskillId", params.subskillId);
      if (params?.status) qs.set("status", params.status);
      if (params?.state) qs.set("state", params.state);
      if (params?.q) qs.set("q", params.q);
      const suffix = qs.toString() ? `?${qs.toString()}` : "";
      return requestJson<{ cards: FlashcardDto[] }>(`/api/cards${suffix}`);
    },
    createCard(input: CreateManualCardInput): Promise<{ card: FlashcardDto }> {
      return requestJson<{ card: FlashcardDto }>("/api/cards", {
        method: "POST",
        body: JSON.stringify(input),
      });
    },
    updateCard(
      cardId: string,
      input: UpdateCardInput
    ): Promise<{ card: FlashcardDto }> {
      return requestJson<{ card: FlashcardDto }>(
        `/api/cards/${encodeURIComponent(cardId)}`,
        {
          method: "PATCH",
          body: JSON.stringify(input),
        }
      );
    },
    deleteCard(cardId: string): Promise<{ deleted: boolean }> {
      return requestJson<{ deleted: boolean }>(
        `/api/cards/${encodeURIComponent(cardId)}`,
        {
          method: "DELETE",
        }
      );
    },
    listDueCards(params?: {
      topicId?: string;
      subskillId?: string;
    }): Promise<{ cards: FlashcardDto[]; retentionPreset: RetentionPreset }> {
      const qs = new URLSearchParams();
      if (params?.topicId) qs.set("topicId", params.topicId);
      if (params?.subskillId) qs.set("subskillId", params.subskillId);
      const suffix = qs.toString() ? `?${qs.toString()}` : "";
      return requestJson<{
        cards: FlashcardDto[];
        retentionPreset: RetentionPreset;
      }>(`/api/cards/due${suffix}`);
    },
    reviewCard(
      cardId: string,
      input: ReviewCardInput
    ): Promise<ReviewCardResult> {
      return requestJson<ReviewCardResult>(
        `/api/cards/${encodeURIComponent(cardId)}/review`,
        {
          method: "POST",
          body: JSON.stringify(input),
        }
      );
    },
    listCohorts(
      topicId?: string
    ): Promise<{ cohorts: CohortSummary[]; retentionPreset: RetentionPreset }> {
      const suffix = topicId ? `?topicId=${encodeURIComponent(topicId)}` : "";
      return requestJson<{
        cohorts: CohortSummary[];
        retentionPreset: RetentionPreset;
      }>(`/api/cohorts${suffix}`);
    },
    synthesizeCohort(subskillId: string): Promise<{
      article: { id: string; slug: string; title: string };
      section: { id: string; title: string };
    }> {
      return requestJson(
        `/api/cohorts/${encodeURIComponent(subskillId)}/synthesize`,
        {
          method: "POST",
          body: "{}",
        }
      );
    },
    getKbCatalog(q?: string): Promise<{
      articles: KbArticleSummary[];
      cohorts: CohortSummary[];
      hits: KbSearchHitDto[];
      query: string;
    }> {
      const suffix = q?.trim() ? `?q=${encodeURIComponent(q.trim())}` : "";
      return requestJson(`/api/kb${suffix}`);
    },
    getKbArticle(slug: string): Promise<KbArticleDetail> {
      return requestJson<KbArticleDetail>(
        `/api/kb/${encodeURIComponent(slug)}`
      );
    },
    updateKbOverview(
      slug: string,
      input: UpdateKbOverviewInput
    ): Promise<{ article: { id: string; slug: string; overviewMarkdown: string } }> {
      return requestJson(`/api/kb/${encodeURIComponent(slug)}/overview`, {
        method: "PUT",
        body: JSON.stringify(input),
      });
    },
    createCustomKbSection(
      slug: string,
      input: CreateCustomKbSectionInput
    ): Promise<{ section: { id: string; title: string } }> {
      return requestJson(`/api/kb/${encodeURIComponent(slug)}/sections`, {
        method: "POST",
        body: JSON.stringify(input),
      });
    },
    updateKbSection(
      sectionId: string,
      input: UpdateKbSectionInput
    ): Promise<{ section: { id: string } }> {
      return requestJson(`/api/kb/sections/${encodeURIComponent(sectionId)}`, {
        method: "PATCH",
        body: JSON.stringify(input),
      });
    },
    deleteKbSection(sectionId: string): Promise<{ deleted: boolean }> {
      return requestJson<{ deleted: boolean }>(
        `/api/kb/sections/${encodeURIComponent(sectionId)}`,
        {
          method: "DELETE",
        }
      );
    },
    listKbRevisions(slug: string): Promise<{ revisions: KbRevisionDto[] }> {
      return requestJson<{ revisions: KbRevisionDto[] }>(
        `/api/kb/${encodeURIComponent(slug)}/revisions`
      );
    },
    restoreKbRevision(
      slug: string,
      revisionId: string
    ): Promise<{ section: { id: string } }> {
      return requestJson(
        `/api/kb/${encodeURIComponent(slug)}/revisions/${encodeURIComponent(revisionId)}/restore`,
        {
          method: "POST",
          body: "{}",
        }
      );
    },
    async downloadKbExport(slug?: string): Promise<void> {
      const suffix = slug ? `?slug=${encodeURIComponent(slug)}` : "";
      const response = await executeWithAuthRetry(`/api/kb/export${suffix}`);
      if (!response.ok) {
        throw await parseErrorResponse(response);
      }
      const blob = await response.blob();
      const defaultName = slug
        ? `${slug}.md`
        : "skilling-knowledgebase.zip";
      const filename = extractFilenameFromDisposition(
        response.headers.get("content-disposition"),
        defaultName
      );
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = filename;
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    },
    getSettings(): Promise<PublicSettings> {
      return requestJson<PublicSettings>("/api/settings");
    },
    listProviderModels(params: {
      provider: LLMProviderId;
      baseUrl?: string;
      refresh?: boolean;
    }): Promise<ProviderModelsResponse> {
      const qs = new URLSearchParams();
      qs.set("provider", params.provider);
      if (params.baseUrl?.trim()) qs.set("baseUrl", params.baseUrl.trim());
      if (params.refresh) qs.set("refresh", "1");
      return requestJson<ProviderModelsResponse>(
        `/api/settings/models?${qs.toString()}`
      );
    },
    updateSettings(input: UpdateSettingsInput): Promise<PublicSettings> {
      return requestJson<PublicSettings>("/api/settings", {
        method: "PUT",
        body: JSON.stringify(input),
      });
    },
    testLLMConnection(input: TestLLMInput): Promise<TestLLMResult> {
      return requestJson<TestLLMResult>("/api/settings/test-llm", {
        method: "POST",
        body: JSON.stringify(input),
      });
    },
  };
}

const defaultClient = createApiClient();

export const getOverview = defaultClient.getOverview;
export const submitLearnIntake = defaultClient.submitLearnIntake;
export const listTopics = defaultClient.listTopics;
export const getTopicDetail = defaultClient.getTopicDetail;
export const createTopic = defaultClient.createTopic;
export const updateTopic = defaultClient.updateTopic;
export const deleteTopic = defaultClient.deleteTopic;
export const startTopicSession = defaultClient.startTopicSession;
export const streamSocraticTurn = defaultClient.streamSocraticTurn;
export const closeSession = defaultClient.closeSession;
export const commitSessionCards = defaultClient.commitSessionCards;
export const listCards = defaultClient.listCards;
export const createCard = defaultClient.createCard;
export const updateCard = defaultClient.updateCard;
export const deleteCard = defaultClient.deleteCard;
export const listDueCards = defaultClient.listDueCards;
export const reviewCard = defaultClient.reviewCard;
export const listCohorts = defaultClient.listCohorts;
export const synthesizeCohort = defaultClient.synthesizeCohort;
export const getKbCatalog = defaultClient.getKbCatalog;
export const getKbArticle = defaultClient.getKbArticle;
export const updateKbOverview = defaultClient.updateKbOverview;
export const createCustomKbSection = defaultClient.createCustomKbSection;
export const updateKbSection = defaultClient.updateKbSection;
export const deleteKbSection = defaultClient.deleteKbSection;
export const listKbRevisions = defaultClient.listKbRevisions;
export const restoreKbRevision = defaultClient.restoreKbRevision;
export const downloadKbExport = defaultClient.downloadKbExport;
export const getSettings = defaultClient.getSettings;
export const listProviderModels = defaultClient.listProviderModels;
export const updateSettings = defaultClient.updateSettings;
export const testLLMConnection = defaultClient.testLLMConnection;
