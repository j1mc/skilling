import { createHash } from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import {
  ApiError,
  createApiClient,
  EMPTY_SHA256,
  sha256Hex,
  type ClientSocraticStreamEvent,
} from "../src/client/api/client.js";
import {
  completeCognitoCallback,
  COOKIE_ACCESS_TOKEN,
  COOKIE_EXPIRES_AT,
  COOKIE_PKCE_STATE,
  COOKIE_PKCE_VERIFIER,
  COOKIE_REFRESH_TOKEN,
  getValidAccessToken,
  resetCognitoAuthStateForTests,
  sanitizeReturnToPath,
  signOutCognito,
  startCognitoLogin,
  type CognitoAuthEnvLike,
} from "../src/client/auth/cognitoAuth.js";
import {
  CookieStorage,
  type CookieDocumentLike,
} from "../src/client/auth/cookieStorage.js";
import {
  BOTTOM_LOCK_THRESHOLD_PX,
  createInitialChatScrollState,
  getDistanceFromBottom,
  reduceChatActivityUpdate,
  reduceChatScrollEvent,
  SCROLL_UP_THRESHOLD_PX,
} from "../src/client/chatScrollState.js";
import { createAppHandler } from "../src/server/app.js";
import { openSqliteDataStore } from "../src/server/db/sqliteDataStore.js";
import type { LLMService } from "../src/server/llm/types.js";

interface RecordedCookieWrite {
  rawAssignment: string;
  name: string;
  value: string;
  attributes: string[];
}

function createMockCookieDocument(): {
  doc: CookieDocumentLike;
  writes: RecordedCookieWrite[];
  rawMap: Map<string, string>;
} {
  const rawMap = new Map<string, string>();
  const writes: RecordedCookieWrite[] = [];

  const doc: CookieDocumentLike = {
    get cookie() {
      return Array.from(rawMap.entries())
        .map(([k, v]) => `${k}=${v}`)
        .join("; ");
    },
    set cookie(assignment: string) {
      const parts = assignment.split(";").map((p) => p.trim());
      const [nameVal, ...attributes] = parts;
      if (!nameVal) return;
      const eqIdx = nameVal.indexOf("=");
      if (eqIdx <= 0) return;
      const name = nameVal.slice(0, eqIdx).trim();
      const value = nameVal.slice(eqIdx + 1).trim();
      writes.push({
        rawAssignment: assignment,
        name,
        value,
        attributes,
      });

      const maxAgeAttr = attributes.find((a) =>
        a.toLowerCase().startsWith("max-age=")
      );
      const maxAge = maxAgeAttr ? Number(maxAgeAttr.split("=")[1]) : undefined;
      if (maxAge !== undefined && maxAge <= 0) {
        rawMap.delete(name);
      } else {
        rawMap.set(name, value);
      }
    },
  };

  return { doc, writes, rawMap };
}

function makeFakeJwt(payload: Record<string, unknown>): string {
  const header = Buffer.from(
    JSON.stringify({ alg: "HS256", typ: "JWT" })
  ).toString("base64url");
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return `${header}.${body}.sig`;
}

const TEST_COGNITO_ENV: CognitoAuthEnvLike = {
  VITE_AUTH_MODE: "cognito",
  VITE_COGNITO_DOMAIN: "skilling-auth.auth.us-east-1.amazoncognito.com",
  VITE_COGNITO_CLIENT_ID: "client-id-123",
  VITE_COGNITO_REDIRECT_URI: "https://d123.cloudfront.net/auth/callback",
  VITE_COGNITO_LOGOUT_URI: "https://d123.cloudfront.net/",
  VITE_COGNITO_SCOPES: "openid email",
};

afterEach(() => {
  resetCognitoAuthStateForTests();
});

describe("Host-scoped CookieStorage", () => {
  it("writes Path=/, SameSite=Strict, Secure with no Domain attribute and chunks values > 3KB cleanly", () => {
    const mockDoc = createMockCookieDocument();
    const storage = new CookieStorage({ doc: mockDoc.doc, secure: true });

    storage.setItem("small_key", "hello-world");
    expect(storage.getItem("small_key")).toBe("hello-world");
    const smallWrite = mockDoc.writes[0];
    expect(smallWrite).toBeDefined();
    if (!smallWrite) throw new Error("Expected smallWrite cookie entry");
    expect(smallWrite.attributes).toContain("Path=/");
    expect(smallWrite.attributes).toContain("SameSite=Strict");
    expect(smallWrite.attributes).toContain("Secure");
    expect(smallWrite.rawAssignment.toLowerCase()).not.toContain("domain=");

    // Large payload (> 7 KB) transparently chunks across <= 3,000-char cookies
    const largeJwt = `hdr.${"a".repeat(7200)}.sig`;
    storage.setItem(COOKIE_ACCESS_TOKEN, largeJwt);
    expect(storage.getItem(COOKIE_ACCESS_TOKEN)).toBe(largeJwt);
    expect(mockDoc.rawMap.get(`${COOKIE_ACCESS_TOKEN}.chunks`)).toBe("3");
    for (const [k, v] of mockDoc.rawMap.entries()) {
      expect(k.length + v.length).toBeLessThan(3500);
    }

    // Overwriting with a short value expires old chunk cookies
    storage.setItem(COOKIE_ACCESS_TOKEN, "short-token");
    expect(storage.getItem(COOKIE_ACCESS_TOKEN)).toBe("short-token");
    expect(mockDoc.rawMap.has(`${COOKIE_ACCESS_TOKEN}.chunks`)).toBe(false);
    expect(mockDoc.rawMap.has(`${COOKIE_ACCESS_TOKEN}.0`)).toBe(false);

    storage.removeItem(COOKIE_ACCESS_TOKEN);
    expect(storage.getItem(COOKIE_ACCESS_TOKEN)).toBeNull();
  });
});

describe("Cognito PKCE, StrictMode callback deduplication, proactive refresh & 2-step sign-out", () => {
  it("sanitizes return paths, computes S256 PKCE challenges, deduplicates StrictMode callback, refreshes <120s tokens once, and executes 2-step sign-out", async () => {
    expect(sanitizeReturnToPath("/settings?tab=ai")).toBe("/settings?tab=ai");
    expect(sanitizeReturnToPath("//evil.example.com")).toBe("/");
    expect(sanitizeReturnToPath("https://evil.example.com")).toBe("/");
    expect(sanitizeReturnToPath("/auth/callback?code=123")).toBe("/");

    const mockDoc = createMockCookieDocument();
    const storage = new CookieStorage({ doc: mockDoc.doc, secure: true });
    const navigatedUrls: string[] = [];

    const startRes = await startCognitoLogin({
      env: TEST_COGNITO_ENV,
      storage,
      returnTo: "/learn/topic-42",
      navigateExternal: (url) => navigatedUrls.push(url),
    });

    expect(navigatedUrls).toHaveLength(1);
    const authUrl = new URL(startRes.authorizeUrl);
    expect(authUrl.origin).toBe(
      "https://skilling-auth.auth.us-east-1.amazoncognito.com"
    );
    expect(authUrl.pathname).toBe("/oauth2/authorize");
    expect(authUrl.searchParams.get("code_challenge_method")).toBe("S256");
    expect(authUrl.searchParams.get("scope")).toBe("openid email");

    const storedVerifier = storage.getItem(COOKIE_PKCE_VERIFIER);
    expect(storedVerifier).toBeTruthy();
    const expectedChallenge = createHash("sha256")
      .update(storedVerifier!)
      .digest("base64url");
    expect(startRes.codeChallenge).toBe(expectedChallenge);
    expect(authUrl.searchParams.get("code_challenge")).toBe(expectedChallenge);

    // State mismatch rejects cleanly
    await expect(
      completeCognitoCallback("?code=abc&state=wrong-state", {
        env: TEST_COGNITO_ENV,
        storage,
      })
    ).rejects.toThrow(/Invalid or expired sign-in state/);

    // Re-seed PKCE login and simulate React 19 <StrictMode> double invocation
    const secondLogin = await startCognitoLogin({
      env: TEST_COGNITO_ENV,
      storage,
      returnTo: "/learn/topic-42",
      navigateExternal: () => {},
    });

    const baseNowMs = 1_700_000_000_000;
    const baseNowSec = Math.floor(baseNowMs / 1000);
    let tokenCalls = 0;
    let revokeCalls = 0;

    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.endsWith("/oauth2/token")) {
        tokenCalls += 1;
        const bodyParams = new URLSearchParams(String(init?.body ?? ""));
        const grantType = bodyParams.get("grant_type");
        if (grantType === "authorization_code") {
          expect(bodyParams.get("code")).toBe("one-time-code");
          expect(bodyParams.get("code_verifier")).toBe(
            storage.getItem(COOKIE_PKCE_VERIFIER) || expect.any(String)
          );
          return new Response(
            JSON.stringify({
              access_token: makeFakeJwt({
                sub: "owner-sub",
                exp: baseNowSec + 60, // <120s window to test refresh next
              }),
              refresh_token: "rt-1",
              expires_in: 900,
            }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          );
        }
        if (grantType === "refresh_token") {
          expect(bodyParams.get("refresh_token")).toBe("rt-1");
          return new Response(
            JSON.stringify({
              access_token: makeFakeJwt({
                sub: "owner-sub",
                exp: baseNowSec + 900,
              }),
              refresh_token: "rt-2-rotated",
              expires_in: 900,
            }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          );
        }
      }
      if (url.endsWith("/oauth2/revoke")) {
        revokeCalls += 1;
        const bodyParams = new URLSearchParams(String(init?.body ?? ""));
        expect(bodyParams.get("token")).toBe("rt-2-rotated");
        return new Response("", { status: 200 });
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    };

    const callbackQuery = `?code=one-time-code&state=${encodeURIComponent(
      secondLogin.state
    )}`;
    const [resA, resB] = await Promise.all([
      completeCognitoCallback(callbackQuery, {
        env: TEST_COGNITO_ENV,
        storage,
        fetchImpl: mockFetch,
        nowMs: () => baseNowMs,
      }),
      completeCognitoCallback(callbackQuery, {
        env: TEST_COGNITO_ENV,
        storage,
        fetchImpl: mockFetch,
        nowMs: () => baseNowMs,
      }),
    ]);

    expect(tokenCalls).toBe(1);
    expect(resA.returnTo).toBe("/learn/topic-42");
    expect(resB.returnTo).toBe("/learn/topic-42");
    expect(storage.getItem(COOKIE_PKCE_STATE)).toBeNull();
    expect(storage.getItem(COOKIE_PKCE_VERIFIER)).toBeNull();
    expect(storage.getItem(COOKIE_REFRESH_TOKEN)).toBe("rt-1");

    // Concurrent calls inside <120s window coalesce into a single refresh POST
    const [tok1, tok2] = await Promise.all([
      getValidAccessToken({
        env: TEST_COGNITO_ENV,
        storage,
        fetchImpl: mockFetch,
        nowMs: () => baseNowMs,
      }),
      getValidAccessToken({
        env: TEST_COGNITO_ENV,
        storage,
        fetchImpl: mockFetch,
        nowMs: () => baseNowMs,
      }),
    ]);

    expect(tokenCalls).toBe(2);
    expect(tok1).toBeTruthy();
    expect(tok1).toBe(tok2);
    expect(storage.getItem(COOKIE_REFRESH_TOKEN)).toBe("rt-2-rotated");

    // Subsequent read outside <120s window makes 0 network calls
    const cachedTok = await getValidAccessToken({
      env: TEST_COGNITO_ENV,
      storage,
      fetchImpl: mockFetch,
      nowMs: () => baseNowMs + 60_000,
    });
    expect(cachedTok).toBe(tok1);
    expect(tokenCalls).toBe(2);

    // 2-step sign-out: revoke -> clear cookies -> /logout redirect
    const logoutRedirects: string[] = [];
    await signOutCognito({
      env: TEST_COGNITO_ENV,
      storage,
      fetchImpl: mockFetch,
      navigateExternal: (url) => logoutRedirects.push(url),
    });

    expect(revokeCalls).toBe(1);
    expect(storage.getItem(COOKIE_ACCESS_TOKEN)).toBeNull();
    expect(storage.getItem(COOKIE_REFRESH_TOKEN)).toBeNull();
    expect(storage.getItem(COOKIE_EXPIRES_AT)).toBeNull();
    expect(logoutRedirects).toHaveLength(1);
    expect(logoutRedirects[0]).toBe(
      "https://skilling-auth.auth.us-east-1.amazoncognito.com/logout?client_id=client-id-123&logout_uri=https%3A%2F%2Fd123.cloudfront.net%2F"
    );

    // Even if /oauth2/revoke fails transiently, cookies still clear & logout runs
    storage.setItem(COOKIE_ACCESS_TOKEN, "tok-x");
    storage.setItem(COOKIE_REFRESH_TOKEN, "rt-err");
    const fallbackRedirects: string[] = [];
    await signOutCognito({
      env: TEST_COGNITO_ENV,
      storage,
      fetchImpl: async () => {
        throw new Error("network down");
      },
      navigateExternal: (url) => fallbackRedirects.push(url),
    });
    expect(storage.getItem(COOKIE_ACCESS_TOKEN)).toBeNull();
    expect(fallbackRedirects).toHaveLength(1);
  });
});

describe("Frontend client Web Crypto OAC SHA-256 signing & fetch SSE streaming", () => {
  it("computes x-amz-content-sha256, refreshes Bearer token proactively, and streams Socratic SSE + AbortController", async () => {
    expect(await sha256Hex("")).toBe(EMPTY_SHA256);

    const store = await openSqliteDataStore(":memory:");
    let abortCount = 0;

    const mockLlm: LLMService = {
      async *streamSocraticTurn(input) {
        if (input.userMessage === "abort-me") {
          await new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, 150);
            input.signal?.addEventListener(
              "abort",
              () => {
                abortCount += 1;
                clearTimeout(timer);
                resolve();
              },
              { once: true }
            );
          });
          return;
        }
        yield {
          type: "state_patch",
          subskills: [{ id: "sub-1", title: "B-Tree Indexing", level: 2 }],
        };
        yield { type: "text_delta", delta: "Why do range scans " };
        yield { type: "text_delta", delta: "favor B-trees?" };
        yield {
          type: "done",
          fullText: "Why do range scans favor B-trees?",
        };
      },
      async extractFlashcardsFromSession() {
        return [];
      },
      async planKbEntries() {
        return { suggestions: [] };
      },
      async generateKbEntry(input) {
        return {
          title: input.requestedTitle,
          shortDescription: "Short test description.",
          appliesTo: ["PostgreSQL"],
          confidence: 0.9,
          body: {
            oneSentence: "Test concept.",
            mentalModel: "Mental model.",
            howItWorksMarkdown: "Details.",
            flowSteps: [],
            misconceptions: [],
            whyItMatters: "Matters.",
            callouts: [],
            checkYourself: [],
          },
          relatedLinks: [],
        };
      },
      async testConnection(cfg) {
        return {
          ok: true,
          provider: cfg.provider,
          model: cfg.model,
          latencyMs: 5,
          message: "ok",
        };
      },
    };

    const handler = createAppHandler({
      store,
      llmService: mockLlm,
      env: {
        SKILLING_AUTH_MODE: "cognito",
        ALLOWED_COGNITO_SUB: "owner-sub-1",
        ORIGIN_VERIFY_SECRET: "edge-secret-test",
      },
      sseHeartbeatMs: 15,
      verifyTokenOverride: async (token) => {
        if (token === "fresh-owner-jwt") {
          return { sub: "owner-sub-1" };
        }
        throw new Error("expired token");
      },
    });

    const recordedRequests: Array<{
      method: string;
      url: string;
      sha256Header?: string;
      actualBodySha256: string;
      bodyText: string;
      authHeader?: string;
      skillingAuthHeader?: string;
    }> = [];

    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      const rawBodyStream = new (require("node:stream").PassThrough)() as NodeJS.ReadWriteStream &
        http.IncomingMessage;
      rawBodyStream.method = req.method;
      rawBodyStream.url = req.url;
      // Simulate CloudFront Function URL OAC overwriting Authorization with SigV4
      // while forwarding X-Skilling-Authorization untouched to Lambda.
      rawBodyStream.headers = req.headers["x-skilling-authorization"]
        ? {
            ...req.headers,
            authorization:
              "AWS4-HMAC-SHA256 Credential=cloudfront-oac/20261120/us-east-1/lambda/aws4_request",
          }
        : req.headers;

      req.on("data", (chunk: Buffer) => {
        chunks.push(chunk);
        rawBodyStream.write(chunk);
      });
      req.on("end", () => {
        const rawBuf = Buffer.concat(chunks);
        recordedRequests.push({
          method: req.method ?? "GET",
          url: req.url ?? "/",
          sha256Header:
            typeof req.headers["x-amz-content-sha256"] === "string"
              ? req.headers["x-amz-content-sha256"]
              : undefined,
          actualBodySha256: createHash("sha256").update(rawBuf).digest("hex"),
          bodyText: rawBuf.toString("utf8"),
          authHeader: req.headers.authorization,
          skillingAuthHeader:
            typeof req.headers["x-skilling-authorization"] === "string"
              ? req.headers["x-skilling-authorization"]
              : undefined,
        });
        rawBodyStream.end();
      });
      req.on("close", () => {
        if (!res.writableEnded) {
          res.emit("close");
        }
      });

      void handler(rawBodyStream, res);
    });

    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", () => resolve())
    );
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    try {
      const mockDoc = createMockCookieDocument();
      const storage = new CookieStorage({ doc: mockDoc.doc, secure: true });
      const nowSec = Math.floor(Date.now() / 1000);
      // Expiring in 30s -> triggers proactive refresh before first API call
      storage.setItem(
        COOKIE_ACCESS_TOKEN,
        makeFakeJwt({ sub: "owner-sub-1", exp: nowSec + 30 })
      );
      storage.setItem(COOKIE_EXPIRES_AT, String(nowSec + 30));
      storage.setItem(COOKIE_REFRESH_TOKEN, "rt-initial");

      let refreshCalls = 0;
      const customFetch: typeof fetch = async (input, init) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url.endsWith("/oauth2/token")) {
          refreshCalls += 1;
          return new Response(
            JSON.stringify({
              access_token: "fresh-owner-jwt",
              refresh_token: "rt-refreshed",
              expires_in: 900,
            }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          );
        }
        return fetch(input, init);
      };

      const client = createApiClient({
        baseUrl,
        env: {
          ...TEST_COGNITO_ENV,
        },
        originVerifySecret: "edge-secret-test",
        storage,
        fetchImpl: customFetch,
      });

      const created = await client.createTopic({
        title: "B-Tree Internals",
        targetLevel: 4,
      });
      expect(refreshCalls).toBe(1);
      expect(created.topic.slug).toBe("b-tree-internals");

      // Bodyless POST sends "{}" + matching SHA-256 hash
      const sessionRes = await client.startTopicSession(created.topic.id);
      expect(sessionRes.session.topicId).toBe(created.topic.id);

      const updated = await client.updateSettings({
        llmProvider: "bedrock",
        llmModel: "us.anthropic.claude-sonnet-4-6",
      });
      expect(updated.llmProvider).toBe("bedrock");

      const overview = await client.getOverview();
      expect(overview.topicsCount).toBe(1);

      // Stream Socratic SSE turn and assert events
      const streamEvents: ClientSocraticStreamEvent[] = [];
      for await (const ev of client.streamSocraticTurn(sessionRes.session.id, {
        content: "Explain range scans",
      })) {
        streamEvents.push(ev);
      }

      expect(
        streamEvents.some((e) => e.type === "state_patch")
      ).toBe(true);
      const deltas = streamEvents
        .filter(
          (e): e is Extract<ClientSocraticStreamEvent, { type: "text_delta" }> =>
            e.type === "text_delta"
        )
        .map((e) => e.delta)
        .join("");
      expect(deltas).toBe("Why do range scans favor B-trees?");
      expect(streamEvents.at(-1)).toMatchObject({
        type: "done",
        fullText: "Why do range scans favor B-trees?",
      });

      // Verify OAC headers on every recorded request
      const postCreate = recordedRequests.find(
        (r) => r.method === "POST" && r.url === "/api/topics"
      );
      expect(postCreate?.authHeader).toBe("Bearer fresh-owner-jwt");
      expect(postCreate?.skillingAuthHeader).toBe("Bearer fresh-owner-jwt");
      expect(postCreate?.sha256Header).toBe(postCreate?.actualBodySha256);

      const postSession = recordedRequests.find(
        (r) =>
          r.method === "POST" &&
          r.url === `/api/topics/${created.topic.id}/sessions`
      );
      expect(postSession?.bodyText).toBe("{}");
      expect(postSession?.sha256Header).toBe(postSession?.actualBodySha256);

      const putSettings = recordedRequests.find(
        (r) => r.method === "PUT" && r.url === "/api/settings"
      );
      expect(putSettings?.sha256Header).toBe(putSettings?.actualBodySha256);

      const getOverviewReq = recordedRequests.find(
        (r) => r.method === "GET" && r.url === "/api/overview"
      );
      expect(getOverviewReq?.sha256Header).toBeUndefined();

      const postStream = recordedRequests.find(
        (r) =>
          r.method === "POST" &&
          r.url === `/api/sessions/${sessionRes.session.id}/messages`
      );
      expect(postStream?.sha256Header).toBe(postStream?.actualBodySha256);

      // Verify AbortController cancels fetch SSE stream and propagates to server LLM signal
      const abortController = new AbortController();
      const abortPromise = (async () => {
        for await (const _ of client.streamSocraticTurn(
          sessionRes.session.id,
          { content: "abort-me" },
          { signal: abortController.signal }
        )) {
          // Wait for abort
        }
      })();

      await new Promise((resolve) => setTimeout(resolve, 25));
      abortController.abort();
      await expect(abortPromise).rejects.toThrow();
      await new Promise((resolve) => setTimeout(resolve, 40));
      expect(abortCount).toBe(1);

      // Verify deleteTopic sends expected DELETE URLs with/without deleteKbEntries query param
      const createdB = await client.createTopic({
        title: "Temporary Topic B",
        targetLevel: 4,
      });
      expect(await client.deleteTopic(created.topic.id)).toEqual({
        deleted: true,
      });
      expect(
        await client.deleteTopic(createdB.topic.id, { deleteKbEntries: true })
      ).toEqual({ deleted: true });

      expect(
        recordedRequests.some(
          (r) => r.method === "DELETE" && r.url === `/api/topics/${created.topic.id}`
        )
      ).toBe(true);
      expect(
        recordedRequests.some(
          (r) =>
            r.method === "DELETE" &&
            r.url === `/api/topics/${createdB.topic.id}?deleteKbEntries=true`
        )
      ).toBe(true);

      // Missing origin header / unauthenticated test returns typed ApiError
      const unauthClient = createApiClient({
        baseUrl,
        env: { VITE_AUTH_MODE: "none" },
        originVerifySecret: "wrong-secret",
      });
      await expect(unauthClient.getOverview()).rejects.toBeInstanceOf(ApiError);
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve()))
      );
      await store.close();
    }
  });
});

describe("Chat scroll & New messages visibility state", () => {
  it("keeps button and New messages hidden when at or within threshold of the bottom during streaming and turn completion", () => {
    const initial = createInitialChatScrollState({
      messageCount: 4,
      streamLen: 0,
    });
    const atBottomDom = {
      scrollTop: 1400,
      scrollHeight: 2000,
      clientHeight: 600,
    };

    // User scrolled slightly up inside threshold (e.g. 120px <= 220px) and receives new streamed content
    const slightScrollUp = reduceChatScrollEvent(
      { ...initial, lastScrollTop: 1400 },
      { scrollTop: 1280, scrollHeight: 2000, clientHeight: 600 },
      { messageCount: 4, streamLen: 0 }
    );
    expect(getDistanceFromBottom(atBottomDom)).toBe(0);
    expect(slightScrollUp.userDetached).toBe(true);
    expect(slightScrollUp.isScrolledUp).toBe(false);
    expect(slightScrollUp.hasUnreadBelow).toBe(false);

    const streamingNearBottom = reduceChatActivityUpdate(
      slightScrollUp,
      { scrollTop: 1280, scrollHeight: 2050, clientHeight: 600 }, // dist = 170 <= 220
      { messageCount: 4, streamLen: 48 }
    );
    expect(streamingNearBottom.isScrolledUp).toBe(false);
    expect(streamingNearBottom.hasUnreadBelow).toBe(false);

    const completedAtBottom = reduceChatActivityUpdate(
      initial,
      atBottomDom,
      { messageCount: 6, streamLen: 0 }
    );
    expect(completedAtBottom.isScrolledUp).toBe(false);
    expect(completedAtBottom.hasUnreadBelow).toBe(false);
  });

  it("never flashes the button on transient scrollHeight growth while locked at bottom", () => {
    const locked = createInitialChatScrollState({
      messageCount: 6,
      streamLen: 120,
    });

    // Simulate height growing by 400px for one frame before ChatLayout spring catches up
    const spikedDom = {
      scrollTop: 1400,
      scrollHeight: 2400,
      clientHeight: 600,
    };
    expect(getDistanceFromBottom(spikedDom)).toBe(400);

    const afterGrowth = reduceChatActivityUpdate(locked, spikedDom, {
      messageCount: 8,
      streamLen: 0,
    });
    expect(afterGrowth.userDetached).toBe(false);
    expect(afterGrowth.isScrolledUp).toBe(false);
    expect(afterGrowth.hasUnreadBelow).toBe(false);
  });

  it("shows chevron when scrolled meaningfully up (>220px) and expands to New messages only on new activity", () => {
    let state = {
      ...createInitialChatScrollState({ messageCount: 6, streamLen: 0 }),
      lastScrollTop: 1400,
    };

    const scrolledUpDom = {
      scrollTop: 1400 - 450,
      scrollHeight: 2000,
      clientHeight: 600,
    };
    expect(getDistanceFromBottom(scrolledUpDom)).toBe(450);
    expect(SCROLL_UP_THRESHOLD_PX).toBe(220);

    // Just reading older messages shows scroll button without "New messages" label
    state = reduceChatScrollEvent(state, scrolledUpDom, {
      messageCount: 6,
      streamLen: 0,
    });
    expect(state.userDetached).toBe(true);
    expect(state.isScrolledUp).toBe(true);
    expect(state.hasUnreadBelow).toBe(false);

    // Streaming delta arrives below -> flags hasUnreadBelow
    state = reduceChatActivityUpdate(state, scrolledUpDom, {
      messageCount: 6,
      streamLen: 25,
    });
    expect(state.isScrolledUp).toBe(true);
    expect(state.hasUnreadBelow).toBe(true);

    // Turning into persisted message also keeps hasUnreadBelow flagged while still scrolled up
    state = reduceChatActivityUpdate(
      { ...state, hasUnreadBelow: false },
      scrolledUpDom,
      { messageCount: 8, streamLen: 0 }
    );
    expect(state.hasUnreadBelow).toBe(true);
  });

  it("auto-clears both button and New messages when manually scrolling back within 220px of bottom", () => {
    let state = {
      ...createInitialChatScrollState({ messageCount: 6, streamLen: 0 }),
      lastScrollTop: 950,
      userDetached: true,
      isScrolledUp: true,
      hasUnreadBelow: true,
    };

    // User scrolls manually down so distanceFromBottom = 180px (<= 220px), even before hitting <= 24px
    const nearBottomDom = {
      scrollTop: 1220,
      scrollHeight: 2000,
      clientHeight: 600,
    };
    state = reduceChatScrollEvent(state, nearBottomDom, {
      messageCount: 8,
      streamLen: 0,
    });
    expect(state.isScrolledUp).toBe(false);
    expect(state.hasUnreadBelow).toBe(false);
    expect(state.seenActivity).toEqual({ messageCount: 8, streamLen: 0 });

    // Scrolling all the way within BOTTOM_LOCK_THRESHOLD_PX re-attaches userDetached=false
    const withinBottomLockDom = {
      scrollTop: 2000 - 600 - BOTTOM_LOCK_THRESHOLD_PX,
      scrollHeight: 2000,
      clientHeight: 600,
    };
    state = reduceChatScrollEvent(state, withinBottomLockDom, {
      messageCount: 8,
      streamLen: 0,
    });
    expect(state.userDetached).toBe(false);
    expect(state.isScrolledUp).toBe(false);
    expect(state.hasUnreadBelow).toBe(false);
  });
});
