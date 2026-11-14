import http from "node:http";
import type Database from "better-sqlite3";
import { ZodError } from "zod";
import {
  CreateTopicInputSchema,
  TestLLMInputSchema,
  UpdateSettingsInputSchema,
} from "../shared/contracts.js";
import { createTopic, getWorkspaceOverview, listTopics } from "./db/overviewRepo.js";
import {
  HttpError,
  readJsonBody,
  sendError,
  sendJson,
  tryServeStatic,
} from "./httpUtils.js";
import { createLLMService } from "./llm/llmService.js";
import type { LLMService } from "./llm/types.js";
import {
  getPublicSettings,
  resolveRuntimeLLMConfig,
  updateSettings,
} from "./settings/settingsRepo.js";

export interface AppServerOptions {
  db: Database.Database;
  env?: NodeJS.ProcessEnv;
  llmService?: LLMService;
  staticDir?: string;
}

export function createAppServer(options: AppServerOptions): http.Server {
  const { db, staticDir } = options;
  const env = options.env ?? process.env;
  const llmService =
    options.llmService ?? createLLMService(() => resolveRuntimeLLMConfig(db, env));

  return http.createServer(async (req, res) => {
    const method = req.method ?? "GET";
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const pathname = url.pathname;

    try {
      if (pathname === "/api/health" && method === "GET") {
        db.prepare("SELECT 1").get();
        sendJson(res, 200, {
          ok: true,
          db: "ok",
          timestamp: new Date().toISOString(),
        });
        return;
      }

      if (pathname === "/api/overview" && method === "GET") {
        sendJson(res, 200, getWorkspaceOverview(db, env));
        return;
      }

      if (pathname === "/api/topics" && method === "GET") {
        sendJson(res, 200, { topics: listTopics(db) });
        return;
      }

      if (pathname === "/api/topics" && method === "POST") {
        const body = await readJsonBody(req);
        const input = CreateTopicInputSchema.parse(body);
        const topic = createTopic(db, input);
        sendJson(res, 201, { topic });
        return;
      }

      if (pathname === "/api/settings" && method === "GET") {
        sendJson(res, 200, getPublicSettings(db, env));
        return;
      }

      if (pathname === "/api/settings" && method === "PUT") {
        const body = await readJsonBody(req);
        const input = UpdateSettingsInputSchema.parse(body);
        const updated = updateSettings(db, input, env);
        sendJson(res, 200, updated);
        return;
      }

      if (pathname === "/api/settings/test-llm" && method === "POST") {
        const body = await readJsonBody(req);
        const input = TestLLMInputSchema.parse(body);
        const runtimeConfig = resolveRuntimeLLMConfig(db, env, input);
        const result = await llmService.testConnection(runtimeConfig);
        sendJson(res, 200, result);
        return;
      }

      if (pathname.startsWith("/api/")) {
        sendError(res, 404, "NOT_FOUND", `Route not found: ${method} ${pathname}`);
        return;
      }

      if (staticDir && (method === "GET" || method === "HEAD")) {
        if (tryServeStatic(res, staticDir, pathname)) {
          return;
        }
      }

      sendError(res, 404, "NOT_FOUND", "Not found");
    } catch (err) {
      if (err instanceof HttpError) {
        sendError(res, err.status, err.code, err.message);
        return;
      }
      if (err instanceof ZodError) {
        const details = err.issues
          .map((issue) => `${issue.path.join(".") || "body"}: ${issue.message}`)
          .join("; ");
        sendError(res, 400, "VALIDATION_ERROR", details);
        return;
      }
      const message = err instanceof Error ? err.message : "Internal server error";
      sendError(res, 500, "INTERNAL_ERROR", message);
    }
  });
}
