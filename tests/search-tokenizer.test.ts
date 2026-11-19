import { describe, expect, it } from "vitest";
import {
  indexDocumentTokens,
  parseSearchQuery,
  porterStem,
  tokenizeText,
} from "../src/server/kb/searchTokenizer.js";

describe("Clustered B-Tree KB search tokenizer", () => {
  it("splits camelCase and snake_case identifiers, removes stopwords, and applies Porter stemming", () => {
    const camelTokens = tokenizeText("useOutlineFromMarkdown");
    expect(camelTokens).toContain(porterStem("use"));
    expect(camelTokens).toContain(porterStem("outline"));
    expect(camelTokens).toContain("markdown");
    expect(camelTokens).toContain("useoutlinefrommarkdown");
    expect(camelTokens).not.toContain("from");

    const snakeTokens = tokenizeText("kb_search_tokens");
    expect(snakeTokens).toContain("kb");
    expect(snakeTokens).toContain("search");
    expect(snakeTokens).toContain("token");
    expect(snakeTokens).toContain("kbsearchtokens");

    expect(porterStem("logarithmic")).toBe(porterStem("logarithm"));
    expect(porterStem("clustering")).toBe(porterStem("clustered"));
  });

  it("weights fields by priority and enforces the top-250 token cap per document", () => {
    const manyWords = Array.from({ length: 400 }, (_, i) => `termword${i} alpha`).join(
      " "
    );

    const indexed = indexDocumentTokens({
      articleTitle: "PostgreSQL Indexes",
      sectionTitle: "BTree Internals",
      pitfalls: "Wildcard scans",
      body: manyWords,
    });

    expect(indexed.length).toBe(250);
    const scoreByToken = new Map(indexed.map((t) => [t.token, t.score]));
    expect(scoreByToken.get("postgresql")).toBeGreaterThan(
      scoreByToken.get("btre") ?? scoreByToken.get("btrei") ?? 0
    );
    expect(scoreByToken.get("wildcard")).toBeGreaterThan(
      scoreByToken.get("termword0") ?? 0
    );
  });

  it("produces exact tokens, trailing prefix bounds, and symbol-only LIKE fallback", () => {
    const typeahead = parseSearchQuery("PostgreSQL inde");
    expect(typeahead.isSymbolOnly).toBe(false);
    expect(typeahead.exactTokens).toContain("postgresql");
    expect(typeahead.trailingPrefix).toEqual({
      lower: "ind",
      upper: "ine",
    });

    const trailingSpace = parseSearchQuery("PostgreSQL ");
    expect(trailingSpace.trailingPrefix).toBeUndefined();
    expect(trailingSpace.exactTokens).toContain("postgresql");

    const symbolQuery = parseSearchQuery("::1");
    expect(symbolQuery.isSymbolOnly).toBe(true);
    expect(symbolQuery.exactTokens).toEqual([]);
    expect(symbolQuery.trailingPrefix).toBeUndefined();
    expect(symbolQuery.escapedLikePattern).toBe("%::1%");

    const percentQuery = parseSearchQuery("100%_test");
    expect(percentQuery.escapedLikePattern).toBe("%100\\%\\_test%");
  });
});
