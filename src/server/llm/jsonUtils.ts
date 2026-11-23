import type { z } from "zod";

function scanBalancedJson(source: string, startIdx: number): string | null {
  const opener = source[startIdx];
  if (opener !== "{" && opener !== "[") {
    return null;
  }

  const stack: Array<"}" | "]"> = [opener === "{" ? "}" : "]"];
  let inString = false;
  let escaped = false;

  for (let i = startIdx + 1; i < source.length; i += 1) {
    const ch = source[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }

    if (ch === '"') {
      inString = true;
    } else if (ch === "{") {
      stack.push("}");
    } else if (ch === "[") {
      stack.push("]");
    } else if (ch === "}" || ch === "]") {
      if (stack.pop() !== ch) {
        return null;
      }
      if (stack.length === 0) {
        return source.slice(startIdx, i + 1);
      }
    }
  }

  return null;
}

function unwrapOuterMarkdownFence(trimmed: string): string {
  const fenceStart = trimmed.indexOf("```");
  if (fenceStart === -1) {
    return trimmed;
  }

  const firstObj = trimmed.indexOf("{");
  const firstArr = trimmed.indexOf("[");
  const earliestOpen =
    firstObj !== -1 && firstArr !== -1
      ? Math.min(firstObj, firstArr)
      : Math.max(firstObj, firstArr);

  if (earliestOpen !== -1 && fenceStart > earliestOpen) {
    return trimmed;
  }

  const lineEnd = trimmed.indexOf("\n", fenceStart + 3);
  const lastFence = trimmed.lastIndexOf("```");
  if (lineEnd !== -1 && lastFence > lineEnd) {
    return trimmed.slice(lineEnd + 1, lastFence).trim();
  }

  return trimmed;
}

function escapeLiteralControlCharsInJsonStrings(jsonText: string): string {
  let result = "";
  let inString = false;
  let escaped = false;

  for (let i = 0; i < jsonText.length; i += 1) {
    const ch = jsonText[i];
    if (inString) {
      if (escaped) {
        result += ch;
        escaped = false;
        continue;
      }
      if (ch === "\\") {
        result += ch;
        escaped = true;
        continue;
      }
      if (ch === '"') {
        result += ch;
        inString = false;
        continue;
      }
      if (ch === "\n") {
        result += "\\n";
        continue;
      }
      if (ch === "\r") {
        result += "\\r";
        continue;
      }
      if (ch === "\t") {
        result += "\\t";
        continue;
      }
      result += ch;
      continue;
    }

    if (ch === '"') {
      inString = true;
    }
    result += ch;
  }

  return result;
}

export function extractJsonString(raw: string): string {
  const trimmed = raw.trim();
  if (
    (trimmed.startsWith("{") && trimmed.endsWith("}")) ||
    (trimmed.startsWith("[") && trimmed.endsWith("]"))
  ) {
    if (scanBalancedJson(trimmed, 0) === trimmed) {
      return trimmed;
    }
  }

  const candidate = unwrapOuterMarkdownFence(trimmed);
  const firstObj = candidate.indexOf("{");

  for (let i = 0; i < candidate.length; i += 1) {
    const ch = candidate[i];
    if (ch !== "{" && ch !== "[") {
      continue;
    }
    const slice = scanBalancedJson(candidate, i);
    if (!slice) {
      continue;
    }
    if (
      ch === "[" &&
      firstObj !== -1 &&
      i < firstObj &&
      i + slice.length <= firstObj
    ) {
      continue;
    }
    return slice;
  }

  return firstObj > 0 ? candidate.slice(firstObj) : candidate;
}

export function parseAndValidateJson<T>(
  raw: string,
  schema: z.ZodType<T, z.ZodTypeDef, unknown>
): T {
  const jsonText = extractJsonString(raw);
  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonText);
  } catch (err) {
    if (!(err instanceof SyntaxError)) {
      throw err;
    }
    parsed = JSON.parse(escapeLiteralControlCharsInJsonStrings(jsonText));
  }
  return schema.parse(parsed);
}

export function formatProviderError(err: unknown): string {
  if (err instanceof Error) {
    return err.message;
  }
  return String(err);
}
