import fs from "node:fs";
import type http from "node:http";
import path from "node:path";
import type { Readable } from "node:stream";

export const DEFAULT_JSON_MAX_BYTES = 64 * 1024;
export const LARGE_JSON_MAX_BYTES = 256 * 1024;
export const DEFAULT_SSE_HEARTBEAT_MS = 15_000;

export interface HttpResponseWriter {
  readonly writableEnded: boolean;
  writeHead(
    statusCode: number,
    headers?: Record<string, string | number | string[]>
  ): unknown;
  write(chunk: string | Uint8Array): boolean;
  end(chunk?: string | Uint8Array): unknown;
  once(event: "close" | "finish", listener: () => void): unknown;
}

export class HttpError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export function sendJson(
  res: HttpResponseWriter,
  status: number,
  payload: unknown,
  extraHeaders?: Record<string, string>
): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    ...extraHeaders,
  });
  res.end(body);
}

export function sendError(
  res: HttpResponseWriter,
  status: number,
  code: string,
  message: string,
  req?: Readable
): void {
  const extraHeaders: Record<string, string> | undefined =
    status === 413 ? { Connection: "close" } : undefined;
  if (status === 413 && req) {
    res.once("finish", () => {
      req.destroy();
    });
  }
  sendJson(res, status, { error: { code, message } }, extraHeaders);
}

export async function readJsonBody(
  req: Readable & { headers?: http.IncomingHttpHeaders },
  maxBytes = DEFAULT_JSON_MAX_BYTES
): Promise<unknown> {
  const contentLengthHeader = req.headers?.["content-length"];
  const declaredLength =
    typeof contentLengthHeader === "string"
      ? Number(contentLengthHeader)
      : NaN;
  if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
    throw new HttpError(
      413,
      "PAYLOAD_TOO_LARGE",
      `Request body exceeds ${maxBytes} byte limit.`
    );
  }

  const chunks: Buffer[] = [];
  let totalBytes = 0;

  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    totalBytes += buf.length;
    if (totalBytes > maxBytes) {
      throw new HttpError(
        413,
        "PAYLOAD_TOO_LARGE",
        `Request body exceeds ${maxBytes} byte limit.`
      );
    }
    chunks.push(buf);
  }

  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) {
    return {};
  }

  try {
    return JSON.parse(raw) as unknown;
  } catch {
    throw new HttpError(400, "INVALID_JSON", "Malformed JSON request body.");
  }
}

export interface SseStream {
  send(event: string, data: unknown): void;
  comment(text: string): void;
  close(): void;
}

export function initSseStream(
  res: HttpResponseWriter,
  options: { heartbeatMs?: number } = {}
): SseStream {
  const heartbeatMs = options.heartbeatMs ?? DEFAULT_SSE_HEARTBEAT_MS;

  res.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive",
  });
  res.write(": connected\n\n");

  let closed = false;
  let timer: ReturnType<typeof setInterval> | null = null;

  const stopHeartbeat = () => {
    if (timer !== null) {
      clearInterval(timer);
      timer = null;
    }
  };

  if (heartbeatMs > 0) {
    timer = setInterval(() => {
      if (closed || res.writableEnded) {
        stopHeartbeat();
        return;
      }
      res.write(": keepalive\n\n");
    }, heartbeatMs);
    timer.unref?.();
  }

  res.once("close", () => {
    closed = true;
    stopHeartbeat();
  });

  return {
    send(event: string, data: unknown) {
      if (closed || res.writableEnded) return;
      res.write(`event: ${event}\n`);
      res.write(`data: ${JSON.stringify(data)}\n\n`);
    },
    comment(text: string) {
      if (closed || res.writableEnded) return;
      res.write(`: ${text}\n\n`);
    },
    close() {
      if (closed) return;
      closed = true;
      stopHeartbeat();
      if (!res.writableEnded) {
        res.end();
      }
    },
  };
}

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".ico": "image/x-icon",
};

export function tryServeStatic(
  res: HttpResponseWriter,
  staticDir: string,
  pathname: string
): boolean {
  if (!fs.existsSync(staticDir)) {
    return false;
  }

  const resolvedRoot = path.resolve(staticDir);
  const relPath =
    pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
  const candidate = path.resolve(resolvedRoot, relPath);

  if (
    !candidate.startsWith(resolvedRoot + path.sep) &&
    candidate !== resolvedRoot
  ) {
    sendError(res, 403, "FORBIDDEN", "Forbidden path");
    return true;
  }

  let fileToServe = candidate;
  if (!fs.existsSync(fileToServe) || fs.statSync(fileToServe).isDirectory()) {
    const fallback = path.join(resolvedRoot, "index.html");
    if (!fs.existsSync(fallback)) {
      return false;
    }
    fileToServe = fallback;
  }

  const ext = path.extname(fileToServe).toLowerCase();
  const contentType = MIME_TYPES[ext] ?? "application/octet-stream";
  const content = fs.readFileSync(fileToServe);

  res.writeHead(200, {
    "Content-Type": contentType,
    "Content-Length": content.length,
  });
  res.end(content);
  return true;
}
