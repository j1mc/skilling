import { AsyncLocalStorage } from "node:async_hooks";

export interface RequestMetricsContext {
  dsqlOccRetries: number;
  provider?: string;
  model?: string;
  inputTokens?: number;
  outputTokens?: number;
  cacheReadInputTokens?: number;
  cacheWriteInputTokens?: number;
}

export interface RequestLogPayload {
  timestamp: string;
  requestId: string;
  method: string;
  route: string;
  status: number;
  latencyMs: number;
  provider?: string;
  model?: string;
  inputTokens?: number;
  outputTokens?: number;
  cacheReadInputTokens?: number;
  cacheWriteInputTokens?: number;
  dsqlOccRetries: number;
}

const requestMetricsStorage = new AsyncLocalStorage<RequestMetricsContext>();
let testLogSink: ((line: string) => void) | null = null;

export function setLogSinkForTests(sink: ((line: string) => void) | null): void {
  testLogSink = sink;
}

export function runWithRequestMetrics<T>(fn: () => Promise<T>): Promise<T> {
  return requestMetricsStorage.run({ dsqlOccRetries: 0 }, fn);
}

export function getRequestMetrics(): RequestMetricsContext | undefined {
  return requestMetricsStorage.getStore();
}

export function recordDsqlOccRetry(): void {
  const ctx = requestMetricsStorage.getStore();
  if (ctx) {
    ctx.dsqlOccRetries += 1;
  }
}

export function recordLlmUsage(info: {
  provider?: string;
  model?: string;
  inputTokens?: number;
  outputTokens?: number;
  cacheReadInputTokens?: number;
  cacheWriteInputTokens?: number;
}): void {
  const ctx = requestMetricsStorage.getStore();
  if (!ctx) return;
  if (info.provider) ctx.provider = info.provider;
  if (info.model) ctx.model = info.model;
  if (info.inputTokens !== undefined) {
    ctx.inputTokens = (ctx.inputTokens ?? 0) + info.inputTokens;
  }
  if (info.outputTokens !== undefined) {
    ctx.outputTokens = (ctx.outputTokens ?? 0) + info.outputTokens;
  }
  if (info.cacheReadInputTokens !== undefined) {
    ctx.cacheReadInputTokens =
      (ctx.cacheReadInputTokens ?? 0) + info.cacheReadInputTokens;
  }
  if (info.cacheWriteInputTokens !== undefined) {
    ctx.cacheWriteInputTokens =
      (ctx.cacheWriteInputTokens ?? 0) + info.cacheWriteInputTokens;
  }
}

export function emitRequestLog(
  input: Omit<
    RequestLogPayload,
    | "timestamp"
    | "dsqlOccRetries"
    | "provider"
    | "model"
    | "inputTokens"
    | "outputTokens"
    | "cacheReadInputTokens"
    | "cacheWriteInputTokens"
  > &
    Partial<
      Pick<
        RequestLogPayload,
        | "provider"
        | "model"
        | "inputTokens"
        | "outputTokens"
        | "cacheReadInputTokens"
        | "cacheWriteInputTokens"
        | "dsqlOccRetries"
      >
    >
): void {
  const ctx = requestMetricsStorage.getStore();
  const payload: RequestLogPayload = {
    timestamp: new Date().toISOString(),
    requestId: input.requestId,
    method: input.method,
    route: input.route,
    status: input.status,
    latencyMs: input.latencyMs,
    provider: input.provider ?? ctx?.provider,
    model: input.model ?? ctx?.model,
    inputTokens: input.inputTokens ?? ctx?.inputTokens,
    outputTokens: input.outputTokens ?? ctx?.outputTokens,
    cacheReadInputTokens:
      input.cacheReadInputTokens ?? ctx?.cacheReadInputTokens,
    cacheWriteInputTokens:
      input.cacheWriteInputTokens ?? ctx?.cacheWriteInputTokens,
    dsqlOccRetries: input.dsqlOccRetries ?? ctx?.dsqlOccRetries ?? 0,
  };

  const line = JSON.stringify(payload);
  if (testLogSink) {
    testLogSink(line);
    return;
  }
  if (!process.env.VITEST) {
    console.log(line);
  }
}
