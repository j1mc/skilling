import type { z } from "zod";

export function extractJsonString(raw: string): string {
  const trimmed = raw.trim();
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)\s*```/i);
  if (fenced && fenced[1]) {
    return fenced[1].trim();
  }
  const firstObj = trimmed.indexOf("{");
  const firstArr = trimmed.indexOf("[");
  let start = -1;
  if (firstObj !== -1 && firstArr !== -1) {
    start = Math.min(firstObj, firstArr);
  } else {
    start = Math.max(firstObj, firstArr);
  }
  if (start > 0) {
    return trimmed.slice(start);
  }
  return trimmed;
}

export function parseAndValidateJson<T>(raw: string, schema: z.ZodType<T>): T {
  const jsonText = extractJsonString(raw);
  const parsed: unknown = JSON.parse(jsonText);
  return schema.parse(parsed);
}

export function formatProviderError(err: unknown): string {
  if (err instanceof Error) {
    return err.message;
  }
  return String(err);
}
