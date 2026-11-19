export interface CookieDocumentLike {
  cookie: string;
}

export interface CookieStorageOptions {
  doc?: CookieDocumentLike;
  secure?: boolean;
}

const DEFAULT_COOKIE_MAX_AGE_SECONDS = 7 * 24 * 60 * 60;
const CHUNK_CHAR_LIMIT = 3000;

function resolveDefaultDocument(): CookieDocumentLike | undefined {
  if (typeof document !== "undefined") {
    return document;
  }
  return undefined;
}

function resolveDefaultSecure(): boolean {
  if (typeof window !== "undefined" && window.location) {
    return window.location.protocol === "https:";
  }
  return true;
}

function parseRawCookies(cookieString: string): Map<string, string> {
  const result = new Map<string, string>();
  if (!cookieString) {
    return result;
  }
  const pairs = cookieString.split(";");
  for (const pair of pairs) {
    const trimmed = pair.trim();
    if (!trimmed) continue;
    const eqIndex = trimmed.indexOf("=");
    if (eqIndex <= 0) continue;
    const name = trimmed.slice(0, eqIndex).trim();
    const rawValue = trimmed.slice(eqIndex + 1).trim();
    if (name) {
      result.set(name, rawValue);
    }
  }
  return result;
}

/**
 * Host-scoped, SameSite=Strict cookie storage compatible with PSL-isolated
 * origins (such as `*.cloudfront.net`). Never emits a `Domain=` attribute and
 * never touches `localStorage` or `sessionStorage`. Transparently chunks encoded
 * values > 3,000 bytes so large JWTs stay within the 4 KB browser cookie cap.
 */
export class CookieStorage {
  private readonly getDoc: () => CookieDocumentLike | undefined;
  private readonly secure: boolean;

  constructor(options: CookieStorageOptions = {}) {
    this.getDoc = options.doc ? () => options.doc : resolveDefaultDocument;
    this.secure = options.secure ?? resolveDefaultSecure();
  }

  private writeCookie(name: string, rawValue: string, maxAgeSeconds: number): void {
    const doc = this.getDoc();
    if (!doc) return;

    const attrs = [
      `${name}=${rawValue}`,
      "Path=/",
      "SameSite=Strict",
      `Max-Age=${Math.max(0, Math.floor(maxAgeSeconds))}`,
    ];
    if (this.secure) {
      attrs.push("Secure");
    }
    doc.cookie = attrs.join("; ");
  }

  private expireChunksAndMeta(
    existingMap: Map<string, string>,
    key: string,
    keepCount = 0
  ): void {
    const chunksMetaKey = `${key}.chunks`;
    if (keepCount <= 0 && existingMap.has(chunksMetaKey)) {
      this.writeCookie(chunksMetaKey, "", 0);
    }
    for (const existingKey of existingMap.keys()) {
      if (!existingKey.startsWith(`${key}.`)) continue;
      const suffix = existingKey.slice(key.length + 1);
      if (/^\d+$/.test(suffix)) {
        const idx = Number(suffix);
        if (keepCount <= 0 || idx >= keepCount) {
          this.writeCookie(existingKey, "", 0);
        }
      }
    }
  }

  getItem(key: string): string | null {
    const doc = this.getDoc();
    if (!doc) return null;

    const map = parseRawCookies(doc.cookie);
    const chunksMeta = map.get(`${key}.chunks`);
    if (chunksMeta !== undefined) {
      const count = Number(chunksMeta);
      if (!Number.isInteger(count) || count <= 0) {
        return null;
      }
      const parts: string[] = [];
      for (let i = 0; i < count; i += 1) {
        const part = map.get(`${key}.${i}`);
        if (part === undefined) {
          return null;
        }
        parts.push(part);
      }
      try {
        return decodeURIComponent(parts.join(""));
      } catch {
        return null;
      }
    }

    const raw = map.get(key);
    if (raw === undefined) {
      return null;
    }
    try {
      return decodeURIComponent(raw);
    } catch {
      return raw;
    }
  }

  setItem(
    key: string,
    value: string,
    maxAgeSeconds = DEFAULT_COOKIE_MAX_AGE_SECONDS
  ): void {
    const doc = this.getDoc();
    if (!doc) return;

    const existing = parseRawCookies(doc.cookie);
    const encoded = encodeURIComponent(value);

    if (encoded.length <= CHUNK_CHAR_LIMIT) {
      this.expireChunksAndMeta(existing, key, 0);
      this.writeCookie(key, encoded, maxAgeSeconds);
      return;
    }

    const chunks: string[] = [];
    for (let offset = 0; offset < encoded.length; offset += CHUNK_CHAR_LIMIT) {
      chunks.push(encoded.slice(offset, offset + CHUNK_CHAR_LIMIT));
    }

    if (existing.has(key)) {
      this.writeCookie(key, "", 0);
    }
    this.expireChunksAndMeta(existing, key, chunks.length);
    this.writeCookie(`${key}.chunks`, String(chunks.length), maxAgeSeconds);
    for (let i = 0; i < chunks.length; i += 1) {
      this.writeCookie(`${key}.${i}`, chunks[i], maxAgeSeconds);
    }
  }

  removeItem(key: string): void {
    const doc = this.getDoc();
    if (!doc) return;

    const existing = parseRawCookies(doc.cookie);
    if (existing.has(key)) {
      this.writeCookie(key, "", 0);
    } else {
      // Ensure expiration even if the CookieDocumentLike was externally mutated
      this.writeCookie(key, "", 0);
    }
    this.expireChunksAndMeta(existing, key, 0);
  }
}

export const defaultCookieStorage = new CookieStorage();
