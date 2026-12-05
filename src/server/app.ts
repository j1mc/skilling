import { randomUUID } from "node:crypto";
import http from "node:http";
import net from "node:net";
import type { Readable } from "node:stream";
import type Database from "better-sqlite3";
import * as z from "zod";
import { ZodError } from "zod";
import {
  CardStatusSchema,
  CloseSessionInputSchema,
  CommitSessionCardsInputSchema,
  CreateManualCardInputSchema,
  CreateTopicInputSchema,
  FsrsStateSchema,
  KbEntryTypeSchema,
  LearnIntakeInputSchema,
  LLMProviderIdSchema,
  PlanKbInputSchema,
  ReviewCardInputSchema,
  TestLLMInputSchema,
  UpdateCardInputSchema,
  UpdateSettingsInputSchema,
  UpdateTopicInputSchema,
  type CloseSessionResult,
  type CohortSummary,
  type FlashcardDto,
  type KbCatalogResponse,
  type KbEntryPageResponse,
  type KbGlossaryItemDto,
  type KbSuggestionDto,
  type KbTopicHubResponse,
  type LearnIntakeResult,
  type ProviderModelsResponse,
  type PublicSettings,
  type RetentionPreset,
  type ReviewCardResult,
  type SessionDto,
  type TestLLMResult,
  type TopicDetail,
  type TopicSummary,
  type WorkspaceOverview,
} from "../shared/contracts.js";
import {
  authenticateRequest,
  assertOriginVerifyHeader,
  type VerifyAccessTokenFn,
} from "./auth/jwtVerifier.js";
import { createRateLimiter, type RateLimiter } from "./auth/rateLimiter.js";
import { getWorkspaceOverviewAsync } from "./db/overviewRepo.js";
import { createSqliteDataStore } from "./db/sqliteDataStore.js";
import type {
  DataStore,
  FlashcardWithContextRecord,
} from "./db/types.js";
import { buildExtractionTranscript } from "./flashcards/extractionQuality.js";
import {
  meetsRetentionPreset,
  previewFsrsIntervals,
  scheduleFsrsReview,
} from "./flashcards/fsrsScheduler.js";
import {
  DEFAULT_JSON_MAX_BYTES,
  HttpError,
  type HttpResponseWriter,
  initSseStream,
  LARGE_JSON_MAX_BYTES,
  readJsonBody,
  sendError,
  sendJson,
  tryServeStatic,
} from "./httpUtils.js";
import {
  buildKbCatalogResponse,
  buildKbEntryPageResponse,
  buildKbTopicHubResponse,
  dismissKbSuggestionById,
  generateKbEntryFromInput,
  isSubskillSynthesizableNow,
  listKbGlossaryItems,
  planKbGapsForTopic,
} from "./kb/synthesisService.js";
import { assessLearningIntake } from "./llm/intakeService.js";
import { createLLMService } from "./llm/llmService.js";
import { listProviderModels } from "./llm/modelCatalog.js";
import type { LLMService } from "./llm/types.js";
import {
  emitRequestLog,
  runWithRequestMetrics,
} from "./observability/logger.js";
import {
  getPublicSettingsAsync,
  isCloudMode,
  resolveRuntimeLLMConfigAsync,
  updateSettingsAsync,
} from "./settings/settingsRepo.js";
import {
  applyResumeStateCommand,
  applySocraticStatePatches,
  buildPortableSaveStateBlock,
  buildTopicDetail,
  renderAsciiSkillMap,
  type StatePatchEvent,
} from "./socratic/turnOrchestrator.js";

// Avoid Node 22 Happy Eyeballs 250ms+ stalls when IPv6 is unavailable inside AWS Lambda
if (typeof net.setDefaultAutoSelectFamilyAttemptTimeout === "function") {
  net.setDefaultAutoSelectFamilyAttemptTimeout(500);
}

export interface AppRequest extends Readable {
  method?: string;
  url?: string;
  headers: http.IncomingHttpHeaders;
  abortSignal?: AbortSignal;
}

export type AppRequestHandler = (
  req: AppRequest,
  res: HttpResponseWriter
) => Promise<void>;

export interface AppServerOptions {
  store?: DataStore;
  db?: Database.Database;
  env?: NodeJS.ProcessEnv;
  llmService?: LLMService;
  staticDir?: string;
  verifyTokenOverride?: VerifyAccessTokenFn;
  rateLimiter?: RateLimiter;
  sseHeartbeatMs?: number;
}

const StartSessionInputSchema = z.object({
  focusSubskillId: z.string().min(1).nullable().optional(),
});

const SendMessageInputSchema = z.object({
  content: z.string().trim().min(1, "Message content is required").max(32_000),
  subskillId: z.string().min(1).nullable().optional(),
});

function resolveDataStore(options: AppServerOptions): DataStore {
  if (options.store) {
    return options.store;
  }
  if (options.db) {
    return createSqliteDataStore(options.db);
  }
  throw new Error("createAppHandler requires either options.store or options.db.");
}

function toFlashcardDto(
  card: FlashcardWithContextRecord,
  preset: RetentionPreset,
  cohortActiveCards?: FlashcardWithContextRecord[]
): FlashcardDto {
  const meetsThreshold = meetsRetentionPreset(card, preset);
  const intervalPreviews = cohortActiveCards
    ? previewFsrsIntervals(card, cohortActiveCards, preset)
    : undefined;
  return {
    ...card,
    meetsThreshold,
    intervalPreviews,
  };
}

function toCohortSummaryList(
  metrics: Awaited<ReturnType<DataStore["listCohortMetrics"]>>,
  preset: RetentionPreset
): CohortSummary[] {
  return metrics.map((m) => {
    const passedCards = m.activeCards.filter((c) =>
      meetsRetentionPreset(c, preset)
    ).length;
    return {
      topicId: m.topicId,
      topicTitle: m.topicTitle,
      topicSlug: m.topicSlug,
      subskillId: m.subskillId,
      subskillTitle: m.subskillTitle,
      sortOrder: m.sortOrder,
      level: m.level,
      targetLevel: m.targetLevel,
      kbStatus: m.kbStatus,
      totalActiveCards: m.activeCards.length,
      passedCards,
      turnCount: m.turnCount,
      canSynthesizeNow: isSubskillSynthesizableNow({
        level: m.level,
        activeCardsCount: m.activeCards.length,
        turnCount: m.turnCount,
      }),
      kbEntryCount: m.kbEntryCount,
      pendingSuggestionCount: m.pendingSuggestionCount,
    };
  });
}

export function createAppHandler(options: AppServerOptions): AppRequestHandler {
  const store = resolveDataStore(options);
  const env = options.env ?? process.env;
  const cloudMode = isCloudMode(env);
  const staticDir = cloudMode ? undefined : options.staticDir;
  const rateLimiter = options.rateLimiter ?? createRateLimiter();
  const llmService =
    options.llmService ??
    createLLMService(
      (task) => resolveRuntimeLLMConfigAsync(store, env, undefined, task),
      { env }
    );

  return async (req: AppRequest, res: HttpResponseWriter): Promise<void> => {
    const startedAt = Date.now();
    const requestId = randomUUID();
    const method = (req.method ?? "GET").toUpperCase();
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const pathname = url.pathname;
    let statusCode = 200;

    const respondJson = <T>(status: number, payload: T) => {
      statusCode = status;
      sendJson(res, status, payload);
    };

    const respondError = (status: number, code: string, message: string) => {
      statusCode = status;
      sendError(res, status, code, message, req);
    };

    await runWithRequestMetrics(async () => {
      try {
        if (pathname === "/api/health" && method === "GET") {
          assertOriginVerifyHeader(req.headers, env);
          const isDeep = url.searchParams.get("deep") === "1";
          if (!isDeep) {
            respondJson<{ ok: boolean; db: string; timestamp: string }>(200, {
              ok: true,
              db: "ok",
              timestamp: new Date().toISOString(),
            });
            return;
          }

          const principal = await authenticateRequest(
            req.headers,
            env,
            options.verifyTokenOverride
          );
          rateLimiter.consume(principal.principalId, "crud");
          await store.ping();
          respondJson<{
            ok: boolean;
            db: string;
            deep: boolean;
            timestamp: string;
          }>(200, {
            ok: true,
            db: "ok",
            deep: true,
            timestamp: new Date().toISOString(),
          });
          return;
        }

        if (pathname === "/api/health/ready" && method === "GET") {
          const principal = await authenticateRequest(
            req.headers,
            env,
            options.verifyTokenOverride
          );
          rateLimiter.consume(principal.principalId, "crud");
          await store.ping();
          respondJson<{
            ok: boolean;
            db: string;
            deep: boolean;
            timestamp: string;
          }>(200, {
            ok: true,
            db: "ok",
            deep: true,
            timestamp: new Date().toISOString(),
          });
          return;
        }

        if (pathname.startsWith("/api/")) {
          const principal = await authenticateRequest(
            req.headers,
            env,
            options.verifyTokenOverride
          );

          const isLlmRoute =
            (pathname === "/api/settings/test-llm" && method === "POST") ||
            (pathname === "/api/learn/intake" && method === "POST") ||
            (/^\/api\/sessions\/[^/]+\/messages$/.test(pathname) &&
              method === "POST") ||
            (/^\/api\/sessions\/[^/]+\/close$/.test(pathname) &&
              method === "POST") ||
            (pathname === "/api/kb/plan" && method === "POST") ||
            (pathname === "/api/kb/generate" && method === "POST");

          rateLimiter.consume(
            principal.principalId,
            isLlmRoute ? "llm" : "crud"
          );

          const maxBodyBytes =
            pathname.startsWith("/api/kb/") ||
            pathname === "/api/cards" ||
            /^\/api\/cards\/[^/]+$/.test(pathname) ||
            /^\/api\/sessions\/[^/]+\/cards\/commit$/.test(pathname)
              ? LARGE_JSON_MAX_BYTES
              : DEFAULT_JSON_MAX_BYTES;

          if (pathname === "/api/overview" && method === "GET") {
            respondJson<WorkspaceOverview>(
              200,
              await getWorkspaceOverviewAsync(store, env)
            );
            return;
          }

          if (pathname === "/api/learn/intake" && method === "POST") {
            const body = await readJsonBody(req, maxBodyBytes);
            const input = LearnIntakeInputSchema.parse(body);
            const result = await assessLearningIntake({
              store,
              llmService,
              input,
            });
            respondJson<LearnIntakeResult>(200, result);
            return;
          }

          if (pathname === "/api/topics" && method === "GET") {
            respondJson<{ topics: TopicSummary[] }>(200, {
              topics: await store.listTopics(),
            });
            return;
          }

          if (pathname === "/api/topics" && method === "POST") {
            const body = await readJsonBody(req, maxBodyBytes);
            const input = CreateTopicInputSchema.parse(body);
            const topic = await store.createTopic(input);
            respondJson<{ topic: TopicSummary }>(201, { topic });
            return;
          }

          const topicItemMatch = /^\/api\/topics\/([^/]+)$/.exec(pathname);
          if (topicItemMatch?.[1]) {
            const topicId = decodeURIComponent(topicItemMatch[1]);
            if (method === "GET") {
              const detail = await buildTopicDetail(store, topicId);
              if (!detail) {
                respondError(404, "NOT_FOUND", `Topic ${topicId} not found`);
                return;
              }
              respondJson<TopicDetail>(200, detail);
              return;
            }
            if (method === "PATCH") {
              const body = await readJsonBody(req, maxBodyBytes);
              const input = UpdateTopicInputSchema.parse(body);
              const updated = await store.updateTopic(topicId, input);
              if (!updated) {
                respondError(404, "NOT_FOUND", `Topic ${topicId} not found`);
                return;
              }
              const detail = await buildTopicDetail(store, topicId);
              if (!detail) {
                respondError(404, "NOT_FOUND", `Topic ${topicId} not found`);
                return;
              }
              respondJson<TopicDetail>(200, detail);
              return;
            }
            if (method === "DELETE") {
              const deleteKbEntriesParam = url.searchParams.get("deleteKbEntries");
              const deleteKbEntries =
                deleteKbEntriesParam === "true" || deleteKbEntriesParam === "1";
              const deleted = await store.deleteTopic(topicId, {
                deleteKbEntries,
              });
              if (!deleted) {
                respondError(404, "NOT_FOUND", `Topic ${topicId} not found`);
                return;
              }
              respondJson<{ deleted: boolean }>(200, { deleted: true });
              return;
            }
          }

          const createSessionMatch = /^\/api\/topics\/([^/]+)\/sessions$/.exec(
            pathname
          );
          if (createSessionMatch?.[1] && method === "POST") {
            const topicId = decodeURIComponent(createSessionMatch[1]);
            const topic = await store.getTopicRecordById(topicId);
            if (!topic) {
              respondError(404, "NOT_FOUND", `Topic ${topicId} not found`);
              return;
            }
            const body = await readJsonBody(req, maxBodyBytes);
            const parsed = StartSessionInputSchema.parse(body);
            const focusSubskillId = parsed.focusSubskillId ?? null;

            const existingSessions = await store.listSessionsByTopic(topicId);
            for (const s of existingSessions) {
              if (s.status === "active") {
                await store.updateSession(s.id, { status: "paused" });
              }
            }

            const session = await store.createSession(topicId, focusSubskillId);
            if (focusSubskillId) {
              await store.updateTopic(topicId, {
                currentSubskillId: focusSubskillId,
              });
            }
            respondJson<{ session: SessionDto }>(201, { session });
            return;
          }

          const sessionMsgMatch = /^\/api\/sessions\/([^/]+)\/messages$/.exec(
            pathname
          );
          if (sessionMsgMatch?.[1] && method === "POST") {
            const sessionId = decodeURIComponent(sessionMsgMatch[1]);
            const body = await readJsonBody(req, maxBodyBytes);
            const input = SendMessageInputSchema.parse(body);

            const session = await store.getSessionById(sessionId);
            if (!session) {
              respondError(404, "NOT_FOUND", `Session ${sessionId} not found`);
              return;
            }

            const [topic, subskills, misconceptions, priorMessages] =
              await Promise.all([
                store.getTopicRecordById(session.topicId),
                store.listSubskillsByTopic(session.topicId),
                store.listMisconceptionsByTopic(session.topicId),
                store.listMessagesByTopic(session.topicId, 40),
              ]);
            if (!topic) {
              respondError(
                404,
                "NOT_FOUND",
                `Topic ${session.topicId} not found`
              );
              return;
            }

            let effectiveTopic = topic;
            let effectiveSubskills = subskills;
            const trimmedCmd = input.content.trim();
            const lowerCmd = trimmedCmd.toLowerCase();

            const targetSubskillId =
              input.subskillId ??
              session.focusSubskillId ??
              effectiveTopic.currentSubskillId ??
              null;

            if (lowerCmd === "harder" || lowerCmd === "easier") {
              const delta = lowerCmd === "harder" ? 1 : -1;
              const nextBias = Math.max(
                -3,
                Math.min(3, effectiveTopic.difficultyBias + delta)
              );
              effectiveTopic =
                (await store.updateTopic(effectiveTopic.id, {
                  difficultyBias: nextBias,
                })) ?? effectiveTopic;
            }

            const releaseSse = rateLimiter.acquireSseSlot(
              principal.principalId
            );

            try {
              // Phase A (<15ms): Persist user turn before opening SSE stream
              await store.appendMessage({
                sessionId,
                role: "user",
                content: input.content,
                subskillId: targetSubskillId,
                tutorPhase: effectiveTopic.tutorPhase,
              });

              const abortController = new AbortController();
              if (req.abortSignal) {
                if (req.abortSignal.aborted) {
                  abortController.abort(req.abortSignal.reason);
                } else {
                  req.abortSignal.addEventListener(
                    "abort",
                    () => abortController.abort(req.abortSignal?.reason),
                    { once: true }
                  );
                }
              }
              res.once("close", () => {
                if (!res.writableEnded) {
                  abortController.abort();
                }
              });

              statusCode = 200;
              const sse = initSseStream(res, {
                heartbeatMs: options.sseHeartbeatMs,
              });

              const openMisconceptions = misconceptions
                .filter((m) => !m.resolved)
                .map((m) => ({
                  subskillId: m.subskillId,
                  description: m.description,
                }));

              let fullText = "";
              const collectedPatches: StatePatchEvent[] = [];

              try {
                // Fast deterministic commands ("show progress", "save state", "resume from: ...")
                if (lowerCmd === "save state") {
                  fullText = buildPortableSaveStateBlock({
                    topic: effectiveTopic,
                    subskills: effectiveSubskills,
                    openMisconceptions: openMisconceptions.map(
                      (m) => m.description
                    ),
                  });
                  sse.send("text_delta", { delta: fullText });
                } else if (/^resume\s+from:/i.test(trimmedCmd)) {
                  const resumed = await applyResumeStateCommand({
                    store,
                    topic: effectiveTopic,
                    content: trimmedCmd,
                  });
                  if (resumed.restored) {
                    fullText = resumed.summaryText;
                    sse.send("text_delta", { delta: fullText });
                  }
                } else if (lowerCmd === "show progress") {
                  fullText = `${renderAsciiSkillMap(effectiveTopic, effectiveSubskills)}\n\nReady to continue—which subskill would you like to drill next?`;
                  sse.send("text_delta", { delta: fullText });
                }

                if (!fullText) {
                  // Phase B (DB-free LLM streaming call)
                  for await (const event of llmService.streamSocraticTurn({
                    topicTitle: effectiveTopic.title,
                    topicDescription: effectiveTopic.description,
                    targetLevel: effectiveTopic.targetLevel === 5 ? 5 : 4,
                    tutorPhase: effectiveTopic.tutorPhase,
                    difficultyBias: effectiveTopic.difficultyBias,
                    subskills: effectiveSubskills.map((s) => ({
                      id: s.id,
                      title: s.title,
                      level: s.level,
                      independentChecks: s.independentChecks,
                      unpromptedRecallPassed: s.unpromptedRecallPassed,
                    })),
                    openMisconceptions,
                    history: priorMessages.map((m) => ({
                      role: m.role,
                      content: m.content,
                    })),
                    userMessage: input.content,
                    signal: abortController.signal,
                  })) {
                    if (abortController.signal.aborted) {
                      break;
                    }
                    if (event.type === "text_delta") {
                      fullText += event.delta;
                      sse.send("text_delta", { delta: event.delta });
                    } else if (event.type === "state_patch") {
                      collectedPatches.push(event);
                      sse.send("state_patch", event);
                    } else if (event.type === "done") {
                      fullText = event.fullText || fullText;
                    }
                  }
                }

                // Phase C (<20ms): Persist state patches & assistant reply
                if (!abortController.signal.aborted) {
                  let activeSubskillId = targetSubskillId;
                  if (collectedPatches.length > 0) {
                    const applied = await applySocraticStatePatches({
                      store,
                      topicId: effectiveTopic.id,
                      sessionId,
                      patches: collectedPatches,
                    });
                    effectiveTopic = applied.topic;
                    effectiveSubskills = applied.subskills;
                    activeSubskillId =
                      applied.activeSubskillId ?? activeSubskillId;
                  }

                  const savedAssistant = await store.appendMessage({
                    sessionId,
                    role: "assistant",
                    content: fullText,
                    subskillId: activeSubskillId,
                    tutorPhase: effectiveTopic.tutorPhase,
                    metadataJson:
                      collectedPatches.length > 0
                        ? JSON.stringify({ patches: collectedPatches })
                        : null,
                  });

                  const topicDetail = await buildTopicDetail(
                    store,
                    effectiveTopic.id
                  );
                  sse.send("done", {
                    fullText,
                    messageId: savedAssistant.id,
                    topicDetail,
                  });
                }
              } catch (streamErr) {
                if (!abortController.signal.aborted) {
                  const code =
                    streamErr instanceof HttpError
                      ? streamErr.code
                      : "LLM_STREAM_ERROR";
                  const message =
                    streamErr instanceof Error
                      ? streamErr.message
                      : "Streaming turn failed";
                  sse.send("error", { code, message });
                }
              } finally {
                sse.close();
              }
            } finally {
              releaseSse();
            }
            return;
          }

          const sessionCloseMatch = /^\/api\/sessions\/([^/]+)\/close$/.exec(
            pathname
          );
          if (sessionCloseMatch?.[1] && method === "POST") {
            const sessionId = decodeURIComponent(sessionCloseMatch[1]);
            const body = await readJsonBody(req, maxBodyBytes);
            const input = CloseSessionInputSchema.parse(body);

            const session = await store.getSessionById(sessionId);
            if (!session) {
              respondError(404, "NOT_FOUND", `Session ${sessionId} not found`);
              return;
            }

            const [topic, subskills, misconceptions, allMessages, existingCards, settings] =
              await Promise.all([
                store.getTopicRecordById(session.topicId),
                store.listSubskillsByTopic(session.topicId),
                store.listMisconceptionsByTopic(session.topicId),
                store.listMessagesBySession(sessionId),
                store.listFlashcards({
                  topicId: session.topicId,
                  status: "all",
                  limit: 200,
                }),
                getPublicSettingsAsync(store, env),
              ]);
            if (!topic) {
              respondError(
                404,
                "NOT_FOUND",
                `Topic ${session.topicId} not found`
              );
              return;
            }

            const watermarkIdx = session.lastExtractedMessageId
              ? allMessages.findIndex(
                  (m) => m.id === session.lastExtractedMessageId
                )
              : -1;
            const newMessages =
              watermarkIdx >= 0
                ? allMessages.slice(watermarkIdx + 1)
                : allMessages;
            const userTurns = newMessages.filter((m) => m.role === "user");
            const latestMsgId =
              allMessages[allMessages.length - 1]?.id ??
              session.lastExtractedMessageId;
            const openMisconceptionsCount = misconceptions.filter(
              (m) => !m.resolved
            ).length;

            // Early-exit guard (SPEC 2.8): <2 user turns OR zero subskills -> pause cleanly without filler cards
            const firstSubskill = subskills[0];
            if (userTurns.length < 2 || !firstSubskill) {
              const updatedSession =
                (await store.updateSession(sessionId, {
                  status: "paused",
                  lastExtractedMessageId: latestMsgId,
                })) ?? session;
              respondJson<CloseSessionResult>(200, {
                session: updatedSession,
                draftCards: [],
                committedCards: [],
                summary: {
                  turnsAnalyzed: newMessages.length,
                  subskillCount: subskills.length,
                  openMisconceptionsCount,
                  skippedEarlyExit: true,
                },
                autoCommitted: false,
              });
              return;
            }

            const [extractResult, planResult] = await Promise.allSettled([
              llmService.extractFlashcardsFromSession({
                topicTitle: topic.title,
                subskills: subskills.map((s) => ({
                  id: s.id,
                  title: s.title,
                  level: s.level,
                })),
                transcript: buildExtractionTranscript(newMessages),
                misconceptions: misconceptions.map((m) => ({
                  subskillId: m.subskillId,
                  description: m.description,
                  resolved: m.resolved,
                })),
                existingFronts: existingCards.map((c) => c.front),
              }),
              planKbGapsForTopic({
                store,
                llmService,
                topicId: session.topicId,
                sessionId,
              }),
            ]);
            if (extractResult.status === "rejected") {
              throw extractResult.reason;
            }
            const candidates = extractResult.value;
            const kbSuggestionsCreated =
              planResult.status === "fulfilled"
                ? planResult.value.createdCount
                : 0;

            const validSubskillIds = new Set(subskills.map((s) => s.id));
            const fallbackSubskillId =
              topic.currentSubskillId &&
              validSubskillIds.has(topic.currentSubskillId)
                ? topic.currentSubskillId
                : firstSubskill.id;

            const shouldAutoCommit =
              input.autoCommit ?? settings.autoCommitCards;

            const normalizedInputs = candidates.map((c) => ({
              subskillId: validSubskillIds.has(c.subskillId)
                ? c.subskillId
                : fallbackSubskillId,
              cardType: c.cardType,
              front: c.front.trim(),
              back: c.back.trim(),
            }));

            const now = new Date().toISOString();
            if (shouldAutoCommit && normalizedInputs.length > 0) {
              const committedRaw = await store.activateSessionDraftCards(
                sessionId,
                topic.id,
                normalizedInputs
              );
              const updatedSession =
                (await store.updateSession(sessionId, {
                  status: "closed",
                  closedAt: now,
                  lastExtractedMessageId: latestMsgId,
                })) ?? session;

              const contextual = await store.listFlashcards({
                topicId: topic.id,
                status: "active",
                limit: 200,
              });
              const committedIds = new Set(committedRaw.map((c) => c.id));
              const committedCards = contextual
                .filter((c) => committedIds.has(c.id))
                .map((c) => toFlashcardDto(c, settings.retentionPreset));

              respondJson<CloseSessionResult>(200, {
                session: updatedSession,
                draftCards: [],
                committedCards,
                summary: {
                  turnsAnalyzed: newMessages.length,
                  subskillCount: subskills.length,
                  openMisconceptionsCount,
                  skippedEarlyExit: false,
                  kbSuggestionsCreated,
                },
                autoCommitted: true,
              });
              return;
            }

            const createdDrafts =
              normalizedInputs.length > 0
                ? await store.createFlashcards(
                    normalizedInputs.map((c) => ({
                      topicId: topic.id,
                      subskillId: c.subskillId,
                      sourceSessionId: sessionId,
                      cardType: c.cardType,
                      front: c.front,
                      back: c.back,
                      status: "draft",
                    }))
                  )
                : [];

            const updatedSession =
              (await store.updateSession(sessionId, {
                status: "paused",
                lastExtractedMessageId: latestMsgId,
              })) ?? session;

            const draftContextual = await store.listFlashcards({
              topicId: topic.id,
              status: "draft",
              limit: 200,
            });
            const draftIds = new Set(createdDrafts.map((c) => c.id));
            const draftCards = draftContextual
              .filter((c) => draftIds.has(c.id))
              .map((c) => toFlashcardDto(c, settings.retentionPreset));

            respondJson<CloseSessionResult>(200, {
              session: updatedSession,
              draftCards,
              committedCards: [],
              summary: {
                turnsAnalyzed: newMessages.length,
                subskillCount: subskills.length,
                openMisconceptionsCount,
                skippedEarlyExit: false,
                kbSuggestionsCreated,
              },
              autoCommitted: false,
            });
            return;
          }

          const sessionCommitMatch =
            /^\/api\/sessions\/([^/]+)\/cards\/commit$/.exec(pathname);
          if (sessionCommitMatch?.[1] && method === "POST") {
            const sessionId = decodeURIComponent(sessionCommitMatch[1]);
            const body = await readJsonBody(req, maxBodyBytes);
            const input = CommitSessionCardsInputSchema.parse(body);

            const session = await store.getSessionById(sessionId);
            if (!session) {
              respondError(404, "NOT_FOUND", `Session ${sessionId} not found`);
              return;
            }

            const subskills = await store.listSubskillsByTopic(session.topicId);
            const validSubskills = new Set(subskills.map((s) => s.id));
            for (const c of input.cards) {
              if (!validSubskills.has(c.subskillId)) {
                respondError(
                  400,
                  "INVALID_SUBSKILL",
                  `Subskill ${c.subskillId} does not belong to this topic.`
                );
                return;
              }
            }

            const committedRaw = await store.activateSessionDraftCards(
              sessionId,
              session.topicId,
              input.cards
            );
            const now = new Date().toISOString();
            const updatedSession =
              (await store.updateSession(sessionId, {
                status: "closed",
                closedAt: now,
              })) ?? session;

            const settings = await getPublicSettingsAsync(store, env);
            const allActive = await store.listFlashcards({
              topicId: session.topicId,
              status: "active",
              limit: 200,
            });
            const committedSet = new Set(committedRaw.map((c) => c.id));
            const committedCards = allActive
              .filter((c) => committedSet.has(c.id))
              .map((c) => toFlashcardDto(c, settings.retentionPreset));

            respondJson<{ session: SessionDto; committedCards: FlashcardDto[] }>(
              200,
              {
                session: updatedSession,
                committedCards,
              }
            );
            return;
          }

          if (pathname === "/api/cards" && method === "GET") {
            const settings = await getPublicSettingsAsync(store, env);
            const topicId = url.searchParams.get("topicId") || undefined;
            const subskillId = url.searchParams.get("subskillId") || undefined;
            const rawStatus = url.searchParams.get("status");
            const status =
              rawStatus === "all"
                ? "all"
                : rawStatus
                  ? CardStatusSchema.parse(rawStatus)
                  : "active";
            const rawState = url.searchParams.get("state");
            const fsrsState = rawState
              ? FsrsStateSchema.parse(rawState)
              : undefined;
            const query = url.searchParams.get("q") || undefined;

            const cards = await store.listFlashcards({
              topicId,
              subskillId,
              status,
              fsrsState,
              query,
            });
            respondJson<{ cards: FlashcardDto[] }>(200, {
              cards: cards.map((c) =>
                toFlashcardDto(c, settings.retentionPreset)
              ),
            });
            return;
          }

          if (pathname === "/api/cards" && method === "POST") {
            const body = await readJsonBody(req, maxBodyBytes);
            const input = CreateManualCardInputSchema.parse(body);

            const [topic, subskills, settings] = await Promise.all([
              store.getTopicRecordById(input.topicId),
              store.listSubskillsByTopic(input.topicId),
              getPublicSettingsAsync(store, env),
            ]);
            if (!topic) {
              respondError(
                404,
                "NOT_FOUND",
                `Topic ${input.topicId} not found`
              );
              return;
            }
            const subskill = subskills.find((s) => s.id === input.subskillId);
            if (!subskill) {
              respondError(
                400,
                "INVALID_SUBSKILL",
                "Manual cards must link to an existing subskill in the selected topic."
              );
              return;
            }

            const sourceSession = await store.getOrCreateBookkeepingSession(
              topic.id
            );
            const [created] = await store.createFlashcards([
              {
                topicId: topic.id,
                subskillId: subskill.id,
                sourceSessionId: sourceSession.id,
                cardType: input.cardType,
                front: input.front,
                back: input.back,
                status: input.status ?? "active",
              },
            ]);
            if (!created) {
              respondError(
                500,
                "CARD_CREATE_FAILED",
                "Failed to create flashcard."
              );
              return;
            }
            if (
              (input.status ?? "active") === "active" &&
              subskill.kbStatus === "migrated"
            ) {
              await store.updateSubskillKbStatus(subskill.id, "update_pending");
            }

            const full = await store.getFlashcardById(created.id);
            if (!full) {
              respondError(
                500,
                "CARD_LOAD_FAILED",
                `Created flashcard ${created.id} could not be loaded.`
              );
              return;
            }
            respondJson<{ card: FlashcardDto }>(201, {
              card: toFlashcardDto(full, settings.retentionPreset),
            });
            return;
          }

          if (pathname === "/api/cards/due" && method === "GET") {
            const settings = await getPublicSettingsAsync(store, env);
            const topicId = url.searchParams.get("topicId") || undefined;
            const subskillId = url.searchParams.get("subskillId") || undefined;
            const nowIso = new Date().toISOString();

            const [dueCards, allActiveForCohorts] = await Promise.all([
              store.listFlashcards({
                topicId,
                subskillId,
                status: "active",
                dueBeforeIso: nowIso,
                limit: 100,
              }),
              store.listFlashcards({
                topicId,
                status: "active",
                limit: 500,
              }),
            ]);

            const bySubskill = new Map<string, FlashcardWithContextRecord[]>();
            for (const c of allActiveForCohorts) {
              const list = bySubskill.get(c.subskillId) ?? [];
              list.push(c);
              bySubskill.set(c.subskillId, list);
            }

            respondJson<{
              cards: FlashcardDto[];
              retentionPreset: RetentionPreset;
            }>(200, {
              cards: dueCards.map((c) =>
                toFlashcardDto(
                  c,
                  settings.retentionPreset,
                  bySubskill.get(c.subskillId) ?? [c]
                )
              ),
              retentionPreset: settings.retentionPreset,
            });
            return;
          }

          const cardReviewMatch = /^\/api\/cards\/([^/]+)\/review$/.exec(
            pathname
          );
          if (cardReviewMatch?.[1] && method === "POST") {
            const cardId = decodeURIComponent(cardReviewMatch[1]);
            const body = await readJsonBody(req, maxBodyBytes);
            const input = ReviewCardInputSchema.parse(body);

            const [card, settings] = await Promise.all([
              store.getFlashcardById(cardId),
              getPublicSettingsAsync(store, env),
            ]);
            if (!card) {
              respondError(404, "NOT_FOUND", `Flashcard ${cardId} not found`);
              return;
            }

            const nowDate = new Date();
            const reviewedAt = nowDate.toISOString();
            const scheduled = scheduleFsrsReview(card, input.rating, nowDate);

            const recorded = await store.recordFlashcardReview({
              flashcardId: cardId,
              rating: input.rating,
              elapsedMs: input.elapsedMs ?? null,
              stateBefore: scheduled.stateBefore,
              stateAfter: scheduled.stateAfter,
              dueAt: scheduled.dueAt,
              stabilityAfter: scheduled.stabilityAfter,
              difficultyAfter: scheduled.difficultyAfter,
              elapsedDays: scheduled.elapsedDays,
              scheduledDays: scheduled.scheduledDays,
              reps: scheduled.reps,
              lapses: scheduled.lapses,
              consecutiveCorrect: scheduled.consecutiveCorrect,
              reviewedAt,
            });

            if (!recorded) {
              respondError(404, "NOT_FOUND", `Flashcard ${cardId} not found`);
              return;
            }

            const [subskill, activeCohortCards] = await Promise.all([
              store.getSubskillById(card.subskillId),
              store.listFlashcards({
                subskillId: card.subskillId,
                status: "active",
                limit: 200,
              }),
            ]);

            let cohortReadyForKb = false;
            const allPassThreshold =
              activeCohortCards.length >= 1 &&
              activeCohortCards.every((c) =>
                meetsRetentionPreset(c, settings.retentionPreset)
              );

            if (allPassThreshold && subskill) {
              if (subskill.kbStatus === "locked") {
                await store.updateSubskillKbStatus(
                  subskill.id,
                  "ready_to_migrate"
                );
              }
              cohortReadyForKb = subskill.kbStatus !== "migrated";
            }

            const [updatedCard, cohortMetrics] = await Promise.all([
              store.getFlashcardById(cardId),
              store.listCohortMetrics(card.topicId),
            ]);
            const cohortList = toCohortSummaryList(
              cohortMetrics,
              settings.retentionPreset
            );
            const cohort =
              cohortList.find((c) => c.subskillId === card.subskillId) ?? null;

            respondJson<ReviewCardResult>(200, {
              card: updatedCard
                ? toFlashcardDto(updatedCard, settings.retentionPreset)
                : toFlashcardDto(card, settings.retentionPreset),
              cohort,
              cohortReadyForKb,
            });
            return;
          }

          const cardItemMatch = /^\/api\/cards\/([^/]+)$/.exec(pathname);
          if (cardItemMatch?.[1]) {
            const cardId = decodeURIComponent(cardItemMatch[1]);
            if (method === "PATCH") {
              const body = await readJsonBody(req, maxBodyBytes);
              const input = UpdateCardInputSchema.parse(body);
              const updated = await store.updateFlashcard(cardId, input);
              if (!updated) {
                respondError(404, "NOT_FOUND", `Flashcard ${cardId} not found`);
                return;
              }
              const [full, settings] = await Promise.all([
                store.getFlashcardById(cardId),
                getPublicSettingsAsync(store, env),
              ]);
              if (!full) {
                respondError(404, "NOT_FOUND", `Flashcard ${cardId} not found`);
                return;
              }
              respondJson<{ card: FlashcardDto }>(200, {
                card: toFlashcardDto(full, settings.retentionPreset),
              });
              return;
            }
            if (method === "DELETE") {
              const deleted = await store.deleteFlashcard(cardId);
              if (!deleted) {
                respondError(404, "NOT_FOUND", `Flashcard ${cardId} not found`);
                return;
              }
              respondJson<{ deleted: boolean }>(200, { deleted: true });
              return;
            }
          }

          if (pathname === "/api/cohorts" && method === "GET") {
            const topicId = url.searchParams.get("topicId") || undefined;
            const [metrics, settings] = await Promise.all([
              store.listCohortMetrics(topicId),
              getPublicSettingsAsync(store, env),
            ]);
            respondJson<{
              cohorts: CohortSummary[];
              retentionPreset: RetentionPreset;
            }>(200, {
              cohorts: toCohortSummaryList(metrics, settings.retentionPreset),
              retentionPreset: settings.retentionPreset,
            });
            return;
          }

          if (pathname === "/api/kb" && method === "GET") {
            const rawType = url.searchParams.get("type")?.trim();
            const type = rawType ? KbEntryTypeSchema.parse(rawType) : undefined;
            const topicId = url.searchParams.get("topicId")?.trim() || undefined;
            const q = url.searchParams.get("q")?.trim() ?? "";
            respondJson<KbCatalogResponse>(
              200,
              await buildKbCatalogResponse(store, { type, topicId, q })
            );
            return;
          }

          if (pathname === "/api/kb/glossary" && method === "GET") {
            respondJson<{ items: KbGlossaryItemDto[] }>(200, {
              items: await listKbGlossaryItems(store),
            });
            return;
          }

          const kbTopicHubMatch = /^\/api\/kb\/topics\/([^/]+)$/.exec(pathname);
          if (kbTopicHubMatch?.[1] && method === "GET") {
            const topicSlug = decodeURIComponent(kbTopicHubMatch[1]);
            respondJson<KbTopicHubResponse>(
              200,
              await buildKbTopicHubResponse(store, topicSlug)
            );
            return;
          }

          const kbEntrySlugMatch = /^\/api\/kb\/entries\/([^/]+)$/.exec(
            pathname
          );
          if (kbEntrySlugMatch?.[1] && method === "GET") {
            const entrySlug = decodeURIComponent(kbEntrySlugMatch[1]);
            respondJson<KbEntryPageResponse>(
              200,
              await buildKbEntryPageResponse(store, entrySlug)
            );
            return;
          }

          if (pathname === "/api/kb/plan" && method === "POST") {
            const body = await readJsonBody(req, maxBodyBytes);
            const input = PlanKbInputSchema.parse(body);
            respondJson<{
              suggestions: KbSuggestionDto[];
              createdCount: number;
            }>(
              200,
              await planKbGapsForTopic({
                store,
                llmService,
                topicId: input.topicId,
                subskillId: input.subskillId,
              })
            );
            return;
          }

          if (pathname === "/api/kb/generate" && method === "POST") {
            const body = await readJsonBody(req, maxBodyBytes);
            respondJson<KbEntryPageResponse>(
              200,
              await generateKbEntryFromInput({
                store,
                llmService,
                input: body,
              })
            );
            return;
          }

          const kbSuggestionDismissMatch =
            /^\/api\/kb\/suggestions\/([^/]+)\/dismiss$/.exec(pathname);
          if (kbSuggestionDismissMatch?.[1] && method === "POST") {
            const suggestionId = decodeURIComponent(
              kbSuggestionDismissMatch[1]
            );
            const updated = await dismissKbSuggestionById(store, suggestionId);
            if (!updated) {
              respondError(
                404,
                "NOT_FOUND",
                `Suggestion ${suggestionId} not found`
              );
              return;
            }
            respondJson<{ suggestion: KbSuggestionDto }>(200, {
              suggestion: updated,
            });
            return;
          }

          const kbEntryIdMatch = /^\/api\/kb\/entries\/([^/]+)$/.exec(
            pathname
          );
          if (kbEntryIdMatch?.[1] && method === "DELETE") {
            const entryId = decodeURIComponent(kbEntryIdMatch[1]);
            const deleted = await store.deleteKbEntry(entryId);
            if (!deleted) {
              respondError(404, "NOT_FOUND", `KB entry ${entryId} not found`);
              return;
            }
            respondJson<{ deleted: boolean }>(200, { deleted: true });
            return;
          }

          if (pathname === "/api/settings" && method === "GET") {
            respondJson<PublicSettings>(
              200,
              await getPublicSettingsAsync(store, env)
            );
            return;
          }

          if (pathname === "/api/settings" && method === "PUT") {
            const body = await readJsonBody(req, maxBodyBytes);
            const input = UpdateSettingsInputSchema.parse(body);
            const updated = await updateSettingsAsync(store, input, env);
            respondJson<PublicSettings>(200, updated);
            return;
          }

          if (pathname === "/api/settings/models" && method === "GET") {
            const rawProvider = url.searchParams.get("provider");
            const provider = rawProvider
              ? LLMProviderIdSchema.parse(rawProvider)
              : undefined;
            const rawBaseUrl = url.searchParams.get("baseUrl")?.trim();
            const refresh = url.searchParams.get("refresh") === "1";
            const runtimeConfig = await resolveRuntimeLLMConfigAsync(
              store,
              env,
              {
                provider,
                baseUrl: rawBaseUrl || undefined,
              },
              "socratic"
            );
            respondJson<ProviderModelsResponse>(
              200,
              await listProviderModels(runtimeConfig, { env, refresh })
            );
            return;
          }

          if (pathname === "/api/settings/test-llm" && method === "POST") {
            const body = await readJsonBody(req, maxBodyBytes);
            const input = TestLLMInputSchema.parse(body);
            const runtimeConfig = await resolveRuntimeLLMConfigAsync(
              store,
              env,
              input,
              "ping"
            );
            const result = await llmService.testConnection(runtimeConfig);
            respondJson<TestLLMResult>(200, result);
            return;
          }

          respondError(
            404,
            "NOT_FOUND",
            `Route not found: ${method} ${pathname}`
          );
          return;
        }

        if (staticDir && (method === "GET" || method === "HEAD")) {
          if (tryServeStatic(res, staticDir, pathname)) {
            return;
          }
        }

        respondError(404, "NOT_FOUND", "Not found");
      } catch (err) {
        if (err instanceof HttpError) {
          respondError(err.status, err.code, err.message);
          return;
        }
        if (err instanceof ZodError) {
          const details = err.issues
            .map(
              (issue) => `${issue.path.join(".") || "body"}: ${issue.message}`
            )
            .join("; ");
          respondError(400, "VALIDATION_ERROR", details);
          return;
        }
        const message =
          err instanceof Error ? err.message : "Internal server error";
        respondError(500, "INTERNAL_ERROR", message);
      } finally {
        emitRequestLog({
          requestId,
          method,
          route: pathname,
          status: statusCode,
          latencyMs: Date.now() - startedAt,
        });
      }
    });
  };
}

export function createAppServer(options: AppServerOptions): http.Server {
  const handler = createAppHandler(options);
  return http.createServer((req, res) => {
    void handler(req as AppRequest, res);
  });
}
