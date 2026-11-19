import { randomUUID } from "node:crypto";
import http from "node:http";
import net from "node:net";
import type { Readable } from "node:stream";
import type Database from "better-sqlite3";
import { z, ZodError } from "zod";
import {
  CreateTopicInputSchema,
  TestLLMInputSchema,
  UpdateSettingsInputSchema,
} from "../shared/contracts.js";
import {
  authenticateRequest,
  assertOriginVerifyHeader,
  type VerifyAccessTokenFn,
} from "./auth/jwtVerifier.js";
import { createRateLimiter, type RateLimiter } from "./auth/rateLimiter.js";
import { getWorkspaceOverviewAsync } from "./db/overviewRepo.js";
import { createSqliteDataStore } from "./db/sqliteDataStore.js";
import type { DataStore } from "./db/types.js";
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
import { createLLMService } from "./llm/llmService.js";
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

    const respondJson = (status: number, payload: unknown) => {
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
            respondJson(200, {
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
          respondJson(200, {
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
          respondJson(200, {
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
            (/^\/api\/sessions\/[^/]+\/messages$/.test(pathname) &&
              method === "POST");

          rateLimiter.consume(
            principal.principalId,
            isLlmRoute ? "llm" : "crud"
          );

          const maxBodyBytes =
            pathname.startsWith("/api/kb/sections/") ||
            /^\/api\/sessions\/[^/]+\/cards\/commit$/.test(pathname)
              ? LARGE_JSON_MAX_BYTES
              : DEFAULT_JSON_MAX_BYTES;

          if (pathname === "/api/overview" && method === "GET") {
            respondJson(200, await getWorkspaceOverviewAsync(store, env));
            return;
          }

          if (pathname === "/api/topics" && method === "GET") {
            respondJson(200, { topics: await store.listTopics() });
            return;
          }

          if (pathname === "/api/topics" && method === "POST") {
            const body = await readJsonBody(req, maxBodyBytes);
            const input = CreateTopicInputSchema.parse(body);
            const topic = await store.createTopic(input);
            respondJson(201, { topic });
            return;
          }

          const topicDeleteMatch = /^\/api\/topics\/([^/]+)$/.exec(pathname);
          if (topicDeleteMatch && method === "DELETE") {
            const topicId = decodeURIComponent(topicDeleteMatch[1]);
            const deleted = await store.deleteTopic(topicId);
            if (!deleted) {
              respondError(404, "NOT_FOUND", `Topic ${topicId} not found`);
              return;
            }
            respondJson(200, { deleted: true });
            return;
          }

          const createSessionMatch = /^\/api\/topics\/([^/]+)\/sessions$/.exec(
            pathname
          );
          if (createSessionMatch && method === "POST") {
            const topicId = decodeURIComponent(createSessionMatch[1]);
            const topic = await store.getTopicById(topicId);
            if (!topic) {
              respondError(404, "NOT_FOUND", `Topic ${topicId} not found`);
              return;
            }
            const body = await readJsonBody(req, maxBodyBytes);
            const parsed = StartSessionInputSchema.parse(body);
            const session = await store.createSession(
              topicId,
              parsed.focusSubskillId ?? null
            );
            respondJson(201, { session });
            return;
          }

          const sessionMsgMatch = /^\/api\/sessions\/([^/]+)\/messages$/.exec(
            pathname
          );
          if (sessionMsgMatch && method === "POST") {
            const sessionId = decodeURIComponent(sessionMsgMatch[1]);
            const body = await readJsonBody(req, maxBodyBytes);
            const input = SendMessageInputSchema.parse(body);

            const session = await store.getSessionById(sessionId);
            if (!session) {
              respondError(404, "NOT_FOUND", `Session ${sessionId} not found`);
              return;
            }

            const [topic, subskills, priorMessages] = await Promise.all([
              store.getTopicById(session.topicId),
              store.listSubskillsByTopic(session.topicId),
              store.listMessagesBySession(sessionId),
            ]);
            if (!topic) {
              respondError(
                404,
                "NOT_FOUND",
                `Topic ${session.topicId} not found`
              );
              return;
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
                subskillId: input.subskillId ?? null,
                tutorPhase: topic.tutorPhase,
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

              let fullText = "";
              try {
                // Phase B (DB-free LLM call)
                for await (const event of llmService.streamSocraticTurn({
                  topicTitle: topic.title,
                  topicDescription: topic.description,
                  targetLevel: topic.targetLevel === 5 ? 5 : 4,
                  tutorPhase: topic.tutorPhase,
                  difficultyBias: 0,
                  subskills: subskills.map((s) => ({
                    id: s.id,
                    title: s.title,
                    level: s.level,
                    independentChecks: s.independentChecks,
                    unpromptedRecallPassed: s.unpromptedRecallPassed,
                  })),
                  openMisconceptions: [],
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
                    sse.send("state_patch", event);
                  } else if (event.type === "done") {
                    fullText = event.fullText || fullText;
                  }
                }

                // Phase C (<20ms): Persist assistant reply if stream completed
                if (!abortController.signal.aborted) {
                  const savedAssistant = await store.appendMessage({
                    sessionId,
                    role: "assistant",
                    content: fullText,
                    subskillId: input.subskillId ?? null,
                    tutorPhase: topic.tutorPhase,
                  });
                  sse.send("done", {
                    fullText,
                    messageId: savedAssistant.id,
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

          if (pathname === "/api/settings" && method === "GET") {
            respondJson(200, await getPublicSettingsAsync(store, env));
            return;
          }

          if (pathname === "/api/settings" && method === "PUT") {
            const body = await readJsonBody(req, maxBodyBytes);
            const input = UpdateSettingsInputSchema.parse(body);
            const updated = await updateSettingsAsync(store, input, env);
            respondJson(200, updated);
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
            respondJson(200, result);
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
