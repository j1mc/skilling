import { EventEmitter } from "node:events";
import type http from "node:http";
import net from "node:net";
import { Readable } from "node:stream";
import {
  createAppHandler,
  type AppRequest,
  type AppRequestHandler,
} from "./app.js";
import { createDataStore } from "./db/dataStore.js";
import type { HttpResponseWriter } from "./httpUtils.js";

if (typeof net.setDefaultAutoSelectFamilyAttemptTimeout === "function") {
  net.setDefaultAutoSelectFamilyAttemptTimeout(500);
}

const HOP_BY_HOP_HEADERS = new Set([
  "connection",
  "content-length",
  "transfer-encoding",
  "keep-alive",
  "upgrade",
  "te",
  "trailers",
]);

export interface LambdaFunctionUrlEventV2 {
  version?: string;
  rawPath?: string;
  rawQueryString?: string;
  cookies?: string[];
  headers?: Record<string, string | undefined>;
  body?: string | null;
  isBase64Encoded?: boolean;
  requestContext?: {
    http?: {
      method?: string;
      path?: string;
    };
  };
}

export interface LambdaResponseStream {
  write(chunk: string | Uint8Array): boolean;
  end(chunk?: string | Uint8Array): void;
  on(event: string, listener: (...args: unknown[]) => void): unknown;
}

export interface AwsLambdaRuntimeLike {
  streamifyResponse(
    fn: (
      event: LambdaFunctionUrlEventV2,
      responseStream: LambdaResponseStream,
      context?: unknown
    ) => Promise<void>
  ): unknown;
  HttpResponseStream: {
    from(
      underlyingStream: LambdaResponseStream,
      prelude: { statusCode: number; headers: Record<string, string> }
    ): LambdaResponseStream;
  };
}

function getGlobalAwsLambda(): AwsLambdaRuntimeLike | undefined {
  const globalObj = globalThis as { awslambda?: AwsLambdaRuntimeLike };
  return globalObj.awslambda;
}

export function stripHopByHopHeaders(
  headers?: Record<string, string | number | string[]>
): Record<string, string> {
  const clean: Record<string, string> = {};
  if (!headers) return clean;

  for (const [rawKey, rawVal] of Object.entries(headers)) {
    const lower = rawKey.toLowerCase();
    if (HOP_BY_HOP_HEADERS.has(lower) || rawVal === undefined) {
      continue;
    }
    clean[lower] = Array.isArray(rawVal) ? rawVal.join(", ") : String(rawVal);
  }
  return clean;
}

function toIncomingHeaders(
  event: LambdaFunctionUrlEventV2
): http.IncomingHttpHeaders {
  const headers: http.IncomingHttpHeaders = {};
  for (const [k, v] of Object.entries(event.headers ?? {})) {
    if (v !== undefined) {
      headers[k.toLowerCase()] = v;
    }
  }
  if (event.cookies && event.cookies.length > 0) {
    const joined = event.cookies.join("; ");
    headers.cookie = headers.cookie
      ? `${String(headers.cookie)}; ${joined}`
      : joined;
  }
  return headers;
}

function toRequestStream(
  event: LambdaFunctionUrlEventV2,
  headers: http.IncomingHttpHeaders,
  abortSignal: AbortSignal
): AppRequest {
  const chunks: Buffer[] = [];
  if (typeof event.body === "string" && event.body.length > 0) {
    chunks.push(
      Buffer.from(event.body, event.isBase64Encoded ? "base64" : "utf8")
    );
  }
  const readable = Readable.from(chunks) as AppRequest;
  readable.method = event.requestContext?.http?.method ?? "GET";
  const rawPath = event.rawPath ?? event.requestContext?.http?.path ?? "/";
  const rawQuery = event.rawQueryString ? `?${event.rawQueryString}` : "";
  readable.url = `${rawPath}${rawQuery}`;
  readable.headers = headers;
  readable.abortSignal = abortSignal;
  return readable;
}

class LambdaResponseAdapter implements HttpResponseWriter {
  private readonly emitter = new EventEmitter();
  private readonly underlying: LambdaResponseStream;
  private readonly httpResponseStreamFactory: AwsLambdaRuntimeLike["HttpResponseStream"];
  private committedStream: LambdaResponseStream | null = null;
  private hasWritten = false;
  private _writableEnded = false;

  constructor(
    underlying: LambdaResponseStream,
    httpResponseStreamFactory: AwsLambdaRuntimeLike["HttpResponseStream"]
  ) {
    this.underlying = underlying;
    this.httpResponseStreamFactory = httpResponseStreamFactory;
  }

  get writableEnded(): boolean {
    return this._writableEnded;
  }

  writeHead(
    statusCode: number,
    headers?: Record<string, string | number | string[]>
  ): this {
    if (!this.committedStream) {
      const cleanHeaders = stripHopByHopHeaders(headers);
      this.committedStream = this.httpResponseStreamFactory.from(
        this.underlying,
        {
          statusCode,
          headers: cleanHeaders,
        }
      );
    }
    return this;
  }

  write(chunk: string | Uint8Array): boolean {
    if (this._writableEnded) return false;
    if (!this.committedStream) {
      this.writeHead(200);
    }
    this.hasWritten = true;
    return this.committedStream!.write(chunk);
  }

  end(chunk?: string | Uint8Array): this {
    if (this._writableEnded) return this;
    if (!this.committedStream) {
      this.writeHead(200);
    }
    if (chunk !== undefined) {
      this.committedStream!.write(chunk);
      this.hasWritten = true;
    } else if (!this.hasWritten) {
      this.committedStream!.write("");
      this.hasWritten = true;
    }
    this._writableEnded = true;
    this.committedStream!.end();
    this.emitter.emit("finish");
    return this;
  }

  once(event: "close" | "finish", listener: () => void): this {
    this.emitter.once(event, listener);
    return this;
  }

  notifyClosed(): void {
    this.emitter.emit("close");
  }
}

export type AppHandlerSource =
  | AppRequestHandler
  | { getHandler(): Promise<AppRequestHandler> };

export function createLambdaStreamHandler(
  handlerSource: AppHandlerSource,
  awsRuntimeOverride?: Pick<AwsLambdaRuntimeLike, "HttpResponseStream">
) {
  return async (
    event: LambdaFunctionUrlEventV2,
    responseStream: LambdaResponseStream,
    context?: unknown
  ): Promise<void> => {
    if (context && typeof context === "object") {
      (context as { callbackWaitsForEmptyEventLoop?: boolean }).callbackWaitsForEmptyEventLoop =
        false;
    }
    const runtime = awsRuntimeOverride ?? getGlobalAwsLambda();
    if (!runtime?.HttpResponseStream) {
      throw new Error(
        "awslambda.HttpResponseStream is unavailable in this runtime."
      );
    }

    const abortController = new AbortController();
    const resAdapter = new LambdaResponseAdapter(
      responseStream,
      runtime.HttpResponseStream
    );

    responseStream.on("close", () => {
      if (!resAdapter.writableEnded) {
        abortController.abort();
      }
      resAdapter.notifyClosed();
    });

    const headers = toIncomingHeaders(event);
    const req = toRequestStream(event, headers, abortController.signal);
    const appHandler =
      typeof handlerSource === "function"
        ? handlerSource
        : await handlerSource.getHandler();

    await appHandler(req, resAdapter);
    if (!resAdapter.writableEnded) {
      resAdapter.end();
    }
  };
}

let warmHandlerPromise: Promise<AppRequestHandler> | null = null;

function getWarmAppHandler(): Promise<AppRequestHandler> {
  if (!warmHandlerPromise) {
    warmHandlerPromise = (async () => {
      const store = await createDataStore(process.env);
      return createAppHandler({ store, env: process.env });
    })();
  }
  return warmHandlerPromise;
}

const rawInvoker = createLambdaStreamHandler({ getHandler: getWarmAppHandler });
const runtime = getGlobalAwsLambda();

export const handler =
  typeof runtime?.streamifyResponse === "function"
    ? runtime.streamifyResponse(rawInvoker)
    : rawInvoker;
