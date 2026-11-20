import { timingSafeEqual } from "node:crypto";
import type http from "node:http";
import { CognitoJwtVerifier } from "aws-jwt-verify";
import { HttpError } from "../httpUtils.js";

export interface AuthenticatedPrincipal {
  principalId: string;
  sub?: string;
  authenticated: boolean;
}

export type VerifyAccessTokenFn = (
  token: string
) => Promise<{ sub: string; [key: string]: unknown }>;

type CognitoAccessVerifier = ReturnType<
  typeof CognitoJwtVerifier.create<{
    userPoolId: string;
    tokenUse: "access";
    clientId: string;
  }>
>;

const verifierCache = new Map<string, CognitoAccessVerifier>();

function getCognitoVerifier(
  userPoolId: string,
  clientId: string
): CognitoAccessVerifier {
  const key = `${userPoolId}::${clientId}`;
  let verifier = verifierCache.get(key);
  if (!verifier) {
    verifier = CognitoJwtVerifier.create({
      userPoolId,
      tokenUse: "access",
      clientId,
    });
    verifierCache.set(key, verifier);
  }
  return verifier;
}

export function clearJwtVerifierCacheForTests(): void {
  verifierCache.clear();
}

function readSingleHeader(
  headers: http.IncomingHttpHeaders,
  name: string
): string | undefined {
  const val = headers[name.toLowerCase()];
  if (Array.isArray(val)) return val[0];
  return typeof val === "string" ? val : undefined;
}

export function assertOriginVerifyHeader(
  headers: http.IncomingHttpHeaders,
  env: NodeJS.ProcessEnv = process.env
): void {
  const expected = env.ORIGIN_VERIFY_SECRET?.trim();
  if (!expected) return;

  const actual = readSingleHeader(headers, "x-origin-verify")?.trim() ?? "";
  const expectedBuf = Buffer.from(expected, "utf8");
  const actualBuf = Buffer.from(actual, "utf8");

  if (
    expectedBuf.length !== actualBuf.length ||
    !timingSafeEqual(expectedBuf, actualBuf)
  ) {
    throw new HttpError(403, "FORBIDDEN", "Invalid origin verification header.");
  }
}

export async function authenticateRequest(
  headers: http.IncomingHttpHeaders,
  env: NodeJS.ProcessEnv = process.env,
  verifyOverride?: VerifyAccessTokenFn
): Promise<AuthenticatedPrincipal> {
  assertOriginVerifyHeader(headers, env);

  if (env.SKILLING_AUTH_MODE !== "cognito") {
    return { principalId: "local-user", authenticated: false };
  }

  const skillingAuthHeader =
    readSingleHeader(headers, "x-skilling-authorization")?.trim() ?? "";
  const fallbackAuthHeader =
    readSingleHeader(headers, "authorization")?.trim() ?? "";
  const candidateHeader = skillingAuthHeader || fallbackAuthHeader;
  const match = /^Bearer\s+(.+)$/i.exec(candidateHeader);
  const token = match?.[1]?.trim();
  if (!token) {
    throw new HttpError(401, "UNAUTHORIZED", "Missing Bearer access token.");
  }

  let payload: { sub: string; [key: string]: unknown };
  try {
    if (verifyOverride) {
      payload = await verifyOverride(token);
    } else {
      const userPoolId = env.COGNITO_USER_POOL_ID?.trim();
      const clientId = env.COGNITO_CLIENT_ID?.trim();
      if (!userPoolId || !clientId) {
        throw new Error(
          "COGNITO_USER_POOL_ID and COGNITO_CLIENT_ID are required when SKILLING_AUTH_MODE=cognito."
        );
      }
      const verifier = getCognitoVerifier(userPoolId, clientId);
      payload = (await verifier.verify(token)) as {
        sub: string;
        [key: string]: unknown;
      };
    }
  } catch (err) {
    if (err instanceof HttpError) throw err;
    throw new HttpError(401, "UNAUTHORIZED", "Invalid or expired access token.");
  }

  const sub = typeof payload.sub === "string" ? payload.sub : "";
  if (!sub) {
    throw new HttpError(401, "UNAUTHORIZED", "Access token missing sub claim.");
  }

  const allowedSub = env.ALLOWED_COGNITO_SUB?.trim();
  if (allowedSub && sub !== allowedSub) {
    throw new HttpError(
      403,
      "FORBIDDEN",
      "Authenticated principal is not permitted."
    );
  }

  return { principalId: sub, sub, authenticated: true };
}
