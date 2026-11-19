import {
  CookieStorage,
  defaultCookieStorage,
} from "./cookieStorage.js";

export const COOKIE_ACCESS_TOKEN = "skilling_at";
export const COOKIE_REFRESH_TOKEN = "skilling_rt";
export const COOKIE_EXPIRES_AT = "skilling_exp";
export const COOKIE_PKCE_VERIFIER = "skilling_pkce_verifier";
export const COOKIE_PKCE_STATE = "skilling_pkce_state";
export const COOKIE_RETURN_TO = "skilling_return_to";

const SESSION_COOKIE_MAX_AGE_SECONDS = 7 * 24 * 60 * 60;
const PKCE_COOKIE_MAX_AGE_SECONDS = 10 * 60;
const REFRESH_THRESHOLD_SECONDS = 120;

export interface CognitoAuthConfig {
  enabled: boolean;
  domain: string;
  clientId: string;
  redirectUri: string;
  logoutUri: string;
  scopes: string;
}

export interface CognitoAuthEnvLike {
  VITE_AUTH_MODE?: string;
  VITE_COGNITO_DOMAIN?: string;
  VITE_COGNITO_CLIENT_ID?: string;
  VITE_COGNITO_REDIRECT_URI?: string;
  VITE_COGNITO_LOGOUT_URI?: string;
  VITE_COGNITO_SCOPES?: string;
}

export interface CognitoAuthDeps {
  env?: CognitoAuthEnvLike;
  origin?: string;
  storage?: CookieStorage;
  fetchImpl?: typeof fetch;
  navigateExternal?: (url: string) => void;
  nowMs?: () => number;
}

export interface StartLoginOptions extends CognitoAuthDeps {
  returnTo?: string;
}

export interface AuthCallbackResult {
  returnTo: string;
  accessToken: string;
  expiresAtSeconds: number;
}

type AuthStateListener = () => void;
const authListeners = new Set<AuthStateListener>();

const inFlightCallbacks = new Map<string, Promise<AuthCallbackResult>>();
let refreshInFlight: Promise<string | null> | null = null;

function readViteEnv(): CognitoAuthEnvLike {
  if (typeof import.meta !== "undefined" && import.meta.env) {
    return import.meta.env;
  }
  return {};
}

function resolveOrigin(originOverride?: string): string {
  if (originOverride) {
    return originOverride.replace(/\/+$/, "");
  }
  if (typeof window !== "undefined" && window.location) {
    return window.location.origin.replace(/\/+$/, "");
  }
  return "";
}

function resolveStorage(storageOverride?: CookieStorage): CookieStorage {
  return storageOverride ?? defaultCookieStorage;
}

function resolveFetch(fetchOverride?: typeof fetch): typeof fetch {
  return fetchOverride ?? globalThis.fetch.bind(globalThis);
}

function resolveNavigateExternal(
  navigateOverride?: (url: string) => void
): (url: string) => void {
  if (navigateOverride) {
    return navigateOverride;
  }
  return (url: string) => {
    if (typeof window !== "undefined" && window.location) {
      window.location.assign(url);
    }
  };
}

export function subscribeAuthState(listener: AuthStateListener): () => void {
  authListeners.add(listener);
  return () => {
    authListeners.delete(listener);
  };
}

function notifyAuthListeners(): void {
  for (const listener of authListeners) {
    listener();
  }
}

export function notifyAuthExpired(storageOverride?: CookieStorage): void {
  const storage = resolveStorage(storageOverride);
  clearSessionCookies(storage);
  notifyAuthListeners();
}

export function isCognitoAuthEnabled(envOverride?: CognitoAuthEnvLike): boolean {
  const env = envOverride ?? readViteEnv();
  return env.VITE_AUTH_MODE === "cognito";
}

export function resolveCognitoConfig(
  envOverride?: CognitoAuthEnvLike,
  originOverride?: string
): CognitoAuthConfig {
  const env = envOverride ?? readViteEnv();
  const origin = resolveOrigin(originOverride);
  const rawDomain = (env.VITE_COGNITO_DOMAIN ?? "").trim().replace(/\/+$/, "");
  const domain = rawDomain
    ? /^https?:\/\//i.test(rawDomain)
      ? rawDomain
      : `https://${rawDomain}`
    : "";

  const clientId = (env.VITE_COGNITO_CLIENT_ID ?? "").trim();
  const redirectUri =
    (env.VITE_COGNITO_REDIRECT_URI ?? "").trim() ||
    (origin ? `${origin}/auth/callback` : "");
  const logoutUri =
    (env.VITE_COGNITO_LOGOUT_URI ?? "").trim() ||
    (origin ? `${origin}/` : "");
  const scopes = (env.VITE_COGNITO_SCOPES ?? "").trim() || "openid email";

  return {
    enabled: env.VITE_AUTH_MODE === "cognito",
    domain,
    clientId,
    redirectUri,
    logoutUri,
    scopes,
  };
}

export function isCognitoConfigComplete(config: CognitoAuthConfig): boolean {
  return Boolean(config.domain && config.clientId && config.redirectUri);
}

export function sanitizeReturnToPath(rawPath: string | null | undefined): string {
  if (!rawPath) return "/";
  const trimmed = rawPath.trim();
  if (!trimmed.startsWith("/") || trimmed.startsWith("//")) {
    return "/";
  }
  if (trimmed === "/auth/callback" || trimmed.startsWith("/auth/callback?")) {
    return "/";
  }
  return trimmed;
}

function encodeBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

function decodeBase64UrlToUtf8(input: string): string {
  const normalized = input.replace(/-/g, "+").replace(/_/g, "/");
  const padded = normalized + "=".repeat((4 - (normalized.length % 4)) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new TextDecoder("utf-8").decode(bytes);
}

export function parseJwtExpSeconds(token: string): number | null {
  const parts = token.split(".");
  if (parts.length !== 3 || !parts[1]) {
    return null;
  }
  try {
    const payload = JSON.parse(decodeBase64UrlToUtf8(parts[1])) as {
      exp?: unknown;
    };
    if (typeof payload.exp === "number" && Number.isFinite(payload.exp)) {
      return payload.exp;
    }
    return null;
  } catch {
    return null;
  }
}

async function computeS256Challenge(verifier: string): Promise<string> {
  const encoded = new TextEncoder().encode(verifier);
  const digest = await globalThis.crypto.subtle.digest("SHA-256", encoded);
  return encodeBase64Url(new Uint8Array(digest));
}

function randomBase64Url(byteLength: number): string {
  const bytes = new Uint8Array(byteLength);
  globalThis.crypto.getRandomValues(bytes);
  return encodeBase64Url(bytes);
}

function clearPkceCookies(storage: CookieStorage): void {
  storage.removeItem(COOKIE_PKCE_VERIFIER);
  storage.removeItem(COOKIE_PKCE_STATE);
  storage.removeItem(COOKIE_RETURN_TO);
}

export function clearSessionCookies(storage: CookieStorage): void {
  storage.removeItem(COOKIE_ACCESS_TOKEN);
  storage.removeItem(COOKIE_REFRESH_TOKEN);
  storage.removeItem(COOKIE_EXPIRES_AT);
  clearPkceCookies(storage);
}

interface CognitoTokenResponse {
  access_token?: string;
  refresh_token?: string;
  expires_in?: number;
  error?: string;
  error_description?: string;
}

function storeTokenResponse(
  storage: CookieStorage,
  tokens: CognitoTokenResponse,
  nowMs: number
): { accessToken: string; expiresAtSeconds: number } {
  const accessToken = tokens.access_token?.trim();
  if (!accessToken) {
    throw new Error("Cognito token response did not contain an access_token.");
  }

  const parsedExp = parseJwtExpSeconds(accessToken);
  const fallbackExp =
    Math.floor(nowMs / 1000) +
    (typeof tokens.expires_in === "number" && tokens.expires_in > 0
      ? Math.floor(tokens.expires_in)
      : 900);
  const expiresAtSeconds = parsedExp ?? fallbackExp;

  storage.setItem(
    COOKIE_ACCESS_TOKEN,
    accessToken,
    SESSION_COOKIE_MAX_AGE_SECONDS
  );
  storage.setItem(
    COOKIE_EXPIRES_AT,
    String(expiresAtSeconds),
    SESSION_COOKIE_MAX_AGE_SECONDS
  );
  if (tokens.refresh_token?.trim()) {
    storage.setItem(
      COOKIE_REFRESH_TOKEN,
      tokens.refresh_token.trim(),
      SESSION_COOKIE_MAX_AGE_SECONDS
    );
  }

  return { accessToken, expiresAtSeconds };
}

/**
 * Generates an RFC 7636 S256 PKCE verifier/challenge and CSRF state in
 * host-scoped cookies, then navigates the browser to Cognito Managed Login v2.
 */
export async function startCognitoLogin(
  options: StartLoginOptions = {}
): Promise<{ authorizeUrl: string; state: string; codeChallenge: string }> {
  const config = resolveCognitoConfig(options.env, options.origin);
  if (!isCognitoConfigComplete(config)) {
    throw new Error(
      "Cognito authentication is enabled, but VITE_COGNITO_DOMAIN or VITE_COGNITO_CLIENT_ID is missing."
    );
  }

  const storage = resolveStorage(options.storage);
  const returnTo = sanitizeReturnToPath(options.returnTo);
  const codeVerifier = randomBase64Url(32);
  const codeChallenge = await computeS256Challenge(codeVerifier);
  const state = randomBase64Url(24);

  storage.setItem(COOKIE_PKCE_VERIFIER, codeVerifier, PKCE_COOKIE_MAX_AGE_SECONDS);
  storage.setItem(COOKIE_PKCE_STATE, state, PKCE_COOKIE_MAX_AGE_SECONDS);
  storage.setItem(COOKIE_RETURN_TO, returnTo, PKCE_COOKIE_MAX_AGE_SECONDS);

  const params = new URLSearchParams({
    response_type: "code",
    client_id: config.clientId,
    redirect_uri: config.redirectUri,
    scope: config.scopes,
    code_challenge_method: "S256",
    code_challenge: codeChallenge,
    state,
  });

  const authorizeUrl = `${config.domain}/oauth2/authorize?${params.toString()}`;
  const navigateExternal = resolveNavigateExternal(options.navigateExternal);
  navigateExternal(authorizeUrl);

  return { authorizeUrl, state, codeChallenge };
}

/**
 * Handles the `/auth/callback` authorization code exchange cleanly even under
 * React 19 `<StrictMode>` double-invoked mount effects by coalescing per-code
 * exchange promises.
 */
export async function completeCognitoCallback(
  search: string,
  deps: CognitoAuthDeps = {}
): Promise<AuthCallbackResult> {
  const params = new URLSearchParams(
    search.startsWith("?") ? search.slice(1) : search
  );
  const errorParam = params.get("error");
  if (errorParam) {
    const desc = params.get("error_description") ?? errorParam;
    clearPkceCookies(resolveStorage(deps.storage));
    throw new Error(`Sign-in rejected by Cognito: ${desc}`);
  }

  const code = params.get("code")?.trim();
  const state = params.get("state")?.trim();
  if (!code || !state) {
    throw new Error("Missing authorization code or state in callback URL.");
  }

  const config = resolveCognitoConfig(deps.env, deps.origin);
  if (!isCognitoConfigComplete(config)) {
    throw new Error(
      "Cognito configuration is incomplete (VITE_COGNITO_DOMAIN / VITE_COGNITO_CLIENT_ID)."
    );
  }

  const dedupeKey = `${config.clientId}|${config.redirectUri}|${code}`;
  const existingPromise = inFlightCallbacks.get(dedupeKey);
  if (existingPromise) {
    return existingPromise;
  }

  const exchangePromise = (async (): Promise<AuthCallbackResult> => {
    const storage = resolveStorage(deps.storage);
    const fetchImpl = resolveFetch(deps.fetchImpl);
    const nowMs = (deps.nowMs ?? Date.now)();

    const expectedState = storage.getItem(COOKIE_PKCE_STATE);
    const codeVerifier = storage.getItem(COOKIE_PKCE_VERIFIER);
    const returnTo = sanitizeReturnToPath(storage.getItem(COOKIE_RETURN_TO));

    if (!expectedState || state !== expectedState) {
      clearPkceCookies(storage);
      throw new Error(
        "Invalid or expired sign-in state. Please start sign-in again."
      );
    }
    if (!codeVerifier) {
      clearPkceCookies(storage);
      throw new Error(
        "Missing PKCE verifier cookie. Please start sign-in again."
      );
    }

    try {
      const tokenBody = new URLSearchParams({
        grant_type: "authorization_code",
        client_id: config.clientId,
        code,
        redirect_uri: config.redirectUri,
        code_verifier: codeVerifier,
      });

      const response = await fetchImpl(`${config.domain}/oauth2/token`, {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: tokenBody.toString(),
      });

      const payload = (await response
        .json()
        .catch(() => ({}))) as CognitoTokenResponse;
      if (!response.ok) {
        throw new Error(
          payload.error_description ||
            payload.error ||
            `Token exchange failed (${response.status})`
        );
      }

      const { accessToken, expiresAtSeconds } = storeTokenResponse(
        storage,
        payload,
        nowMs
      );
      clearPkceCookies(storage);
      notifyAuthListeners();

      return {
        returnTo,
        accessToken,
        expiresAtSeconds,
      };
    } catch (err) {
      clearPkceCookies(storage);
      throw err;
    }
  })();

  inFlightCallbacks.set(dedupeKey, exchangePromise);
  return exchangePromise;
}

/**
 * Returns the active Cognito Access Token, proactively refreshing via
 * `POST /oauth2/token` (`grant_type=refresh_token`) inside a single-flight lock
 * whenever `exp - now < 120s` (or when `forceRefresh` is requested).
 */
export async function getValidAccessToken(
  options: CognitoAuthDeps & { forceRefresh?: boolean } = {}
): Promise<string | null> {
  if (!isCognitoAuthEnabled(options.env)) {
    return null;
  }

  const config = resolveCognitoConfig(options.env, options.origin);
  if (!isCognitoConfigComplete(config)) {
    return null;
  }

  const storage = resolveStorage(options.storage);
  const nowMsFn = options.nowMs ?? Date.now;
  const nowSeconds = Math.floor(nowMsFn() / 1000);

  const currentAccessToken = storage.getItem(COOKIE_ACCESS_TOKEN);
  const rawExp = storage.getItem(COOKIE_EXPIRES_AT);
  const parsedStoredExp = rawExp !== null ? Number(rawExp) : NaN;
  const expiresAtSeconds = Number.isFinite(parsedStoredExp)
    ? parsedStoredExp
    : currentAccessToken
      ? parseJwtExpSeconds(currentAccessToken)
      : null;

  if (
    !options.forceRefresh &&
    currentAccessToken &&
    expiresAtSeconds !== null &&
    expiresAtSeconds - nowSeconds >= REFRESH_THRESHOLD_SECONDS
  ) {
    return currentAccessToken;
  }

  if (refreshInFlight) {
    return refreshInFlight;
  }

  const refreshToken = storage.getItem(COOKIE_REFRESH_TOKEN);
  if (!refreshToken) {
    if (currentAccessToken) {
      clearSessionCookies(storage);
      notifyAuthListeners();
    }
    return null;
  }

  const fetchImpl = resolveFetch(options.fetchImpl);
  refreshInFlight = (async (): Promise<string | null> => {
    try {
      const body = new URLSearchParams({
        grant_type: "refresh_token",
        client_id: config.clientId,
        refresh_token: refreshToken,
      });

      const response = await fetchImpl(`${config.domain}/oauth2/token`, {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: body.toString(),
      });

      if (!response.ok) {
        clearSessionCookies(storage);
        notifyAuthListeners();
        return null;
      }

      const payload = (await response
        .json()
        .catch(() => ({}))) as CognitoTokenResponse;
      const { accessToken } = storeTokenResponse(storage, payload, nowMsFn());
      return accessToken;
    } catch {
      clearSessionCookies(storage);
      notifyAuthListeners();
      return null;
    } finally {
      refreshInFlight = null;
    }
  })();

  return refreshInFlight;
}

/**
 * 2-step Cognito sign-out:
 * 1) Revoke the rotating refresh token via `POST /oauth2/revoke` and clear
 *    all host-scoped cookies.
 * 2) Redirect to `https://<cognito-domain>/logout` so Cognito's Managed Login
 *    session cookie is invalidated too.
 */
export async function signOutCognito(deps: CognitoAuthDeps = {}): Promise<void> {
  const config = resolveCognitoConfig(deps.env, deps.origin);
  const storage = resolveStorage(deps.storage);
  const fetchImpl = resolveFetch(deps.fetchImpl);
  const navigateExternal = resolveNavigateExternal(deps.navigateExternal);

  const refreshToken = storage.getItem(COOKIE_REFRESH_TOKEN);
  if (refreshToken && config.domain && config.clientId) {
    try {
      const body = new URLSearchParams({
        token: refreshToken,
        client_id: config.clientId,
      });
      await fetchImpl(`${config.domain}/oauth2/revoke`, {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: body.toString(),
      });
    } catch {
      // Never prevent local cookie clear & /logout redirect if revoke fails
    }
  }

  clearSessionCookies(storage);
  notifyAuthListeners();

  if (config.domain && config.clientId) {
    const logoutParams = new URLSearchParams({
      client_id: config.clientId,
      logout_uri: config.logoutUri,
    });
    navigateExternal(`${config.domain}/logout?${logoutParams.toString()}`);
  }
}

export function resetCognitoAuthStateForTests(): void {
  inFlightCallbacks.clear();
  refreshInFlight = null;
}
