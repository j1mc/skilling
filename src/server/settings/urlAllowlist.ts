import net from "node:net";
import { HttpError } from "../httpUtils.js";

export const CLOUD_OPENAI_ENDPOINT_ALLOWLIST: readonly string[] = [
  "https://api.openai.com/v1",
  "https://openrouter.ai/api/v1",
  "https://generativelanguage.googleapis.com/v1beta/openai",
  "https://api.groq.com/openai/v1",
  "https://api.together.xyz/v1",
  "https://api.fireworks.ai/inference/v1",
  "https://api.deepseek.com/v1",
];

export interface CloudAllowlistOptions {
  ssmBaseUrl?: string;
  extraAllowedEnv?: string;
  allowedUrls?: string[];
}

function stripIpv6Brackets(hostname: string): string {
  return hostname.startsWith("[") && hostname.endsWith("]")
    ? hostname.slice(1, -1)
    : hostname;
}

export function normalizeOpenAIBaseUrl(rawUrl: string): string {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new HttpError(400, "UNALLOWED_BASE_URL", "Invalid OpenAI base URL.");
  }

  if (parsed.protocol !== "https:") {
    throw new HttpError(
      400,
      "UNALLOWED_BASE_URL",
      "Cloud OpenAI-compatible base URL must use HTTPS."
    );
  }

  if (parsed.port !== "" && parsed.port !== "443") {
    throw new HttpError(
      400,
      "UNALLOWED_BASE_URL",
      "Cloud OpenAI-compatible base URL must use the default HTTPS port."
    );
  }

  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new HttpError(
      400,
      "UNALLOWED_BASE_URL",
      "Cloud OpenAI-compatible base URL cannot include credentials, query strings, or fragments."
    );
  }

  const cleanHost = stripIpv6Brackets(parsed.hostname.toLowerCase());
  if (
    !cleanHost ||
    cleanHost === "localhost" ||
    cleanHost.endsWith(".localhost") ||
    cleanHost.endsWith(".local") ||
    net.isIP(cleanHost) !== 0
  ) {
    throw new HttpError(
      400,
      "UNALLOWED_BASE_URL",
      "Cloud OpenAI-compatible base URL cannot target localhost or IP literals."
    );
  }

  const normalizedPath = parsed.pathname.replace(/\/+$/, "");
  return `${parsed.protocol}//${cleanHost}${normalizedPath}`;
}

export function getAllowedCloudOpenAIBaseUrls(
  options: CloudAllowlistOptions = {}
): string[] {
  const allowed = new Set<string>(CLOUD_OPENAI_ENDPOINT_ALLOWLIST);

  const tryAdd = (candidate: string | undefined) => {
    const trimmed = candidate?.trim();
    if (!trimmed) return;
    const urlCandidate = /^https?:\/\//i.test(trimmed)
      ? trimmed
      : `https://${trimmed}/v1`;
    try {
      allowed.add(normalizeOpenAIBaseUrl(urlCandidate));
    } catch {
      // Ignore invalid/unsafe operator-configured entries
    }
  };

  tryAdd(options.ssmBaseUrl);

  for (const explicitUrl of options.allowedUrls ?? []) {
    tryAdd(explicitUrl);
  }

  if (options.extraAllowedEnv) {
    for (const part of options.extraAllowedEnv.split(",")) {
      tryAdd(part);
    }
  }

  return Array.from(allowed);
}

export function validateCloudOpenAIBaseUrl(
  rawUrl: string,
  options: CloudAllowlistOptions = {}
): string {
  const normalized = normalizeOpenAIBaseUrl(rawUrl);
  const allowed = getAllowedCloudOpenAIBaseUrls(options);
  if (!allowed.includes(normalized)) {
    throw new HttpError(
      400,
      "UNALLOWED_BASE_URL",
      `OpenAI-compatible base URL "${normalized}" is not in the cloud endpoint allowlist.`
    );
  }
  return normalized;
}
