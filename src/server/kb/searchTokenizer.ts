import type { KbEntryType } from "../../shared/contracts.js";

export interface SearchableDocFields {
  articleTitle?: string;
  sectionTitle?: string;
  shortDescription?: string;
  appliesTo?: string;
  overview?: string;
  pitfalls?: string;
  cardFronts?: string;
  body?: string;
}

const FIELD_WEIGHTS: Record<keyof SearchableDocFields, number> = {
  articleTitle: 4.0,
  sectionTitle: 3.0,
  shortDescription: 2.5,
  appliesTo: 2.0,
  overview: 2.0,
  pitfalls: 1.5,
  cardFronts: 1.2,
  body: 1.0,
};

export interface IndexedSearchToken {
  token: string;
  score: number;
}

export interface PrefixRange {
  lower: string;
  upper: string;
}

export interface ParsedSearchQuery {
  raw: string;
  exactTokens: string[];
  trailingPrefix?: PrefixRange;
  isSymbolOnly: boolean;
  escapedLikePattern: string;
}

const STOPWORDS = new Set([
  "a",
  "an",
  "and",
  "are",
  "as",
  "at",
  "be",
  "been",
  "being",
  "but",
  "by",
  "can",
  "could",
  "did",
  "do",
  "does",
  "doing",
  "done",
  "each",
  "for",
  "from",
  "had",
  "has",
  "have",
  "having",
  "he",
  "her",
  "here",
  "hers",
  "him",
  "his",
  "how",
  "if",
  "in",
  "into",
  "is",
  "it",
  "its",
  "just",
  "may",
  "might",
  "more",
  "most",
  "must",
  "no",
  "nor",
  "not",
  "of",
  "off",
  "on",
  "once",
  "only",
  "or",
  "other",
  "our",
  "out",
  "over",
  "own",
  "same",
  "she",
  "should",
  "so",
  "some",
  "such",
  "than",
  "that",
  "the",
  "their",
  "theirs",
  "them",
  "then",
  "there",
  "these",
  "they",
  "this",
  "those",
  "through",
  "to",
  "too",
  "under",
  "until",
  "up",
  "very",
  "was",
  "we",
  "were",
  "what",
  "when",
  "where",
  "which",
  "while",
  "who",
  "whom",
  "why",
  "will",
  "with",
  "would",
  "you",
  "your",
  "yours",
]);

// --- Porter Stemmer (Porter, 1980) ---

const STEP2_LIST: Record<string, string> = {
  ational: "ate",
  tional: "tion",
  enci: "ence",
  anci: "ance",
  izer: "ize",
  bli: "ble",
  alli: "al",
  entli: "ent",
  eli: "e",
  ousli: "ous",
  ization: "ize",
  ation: "ate",
  ator: "ate",
  alism: "al",
  iveness: "ive",
  fulness: "ful",
  ousness: "ous",
  aliti: "al",
  iviti: "ive",
  biliti: "ble",
  logi: "log",
};

const STEP3_LIST: Record<string, string> = {
  icate: "ic",
  ative: "",
  alize: "al",
  iciti: "ic",
  ical: "ic",
  ful: "",
  ness: "",
};

const CONSONANT = "[^aeiou]";
const VOWEL = "[aeiouy]";
const C_SEQ = `${CONSONANT}[^aeiouy]*`;
const V_SEQ = `${VOWEL}[aeiou]*`;

const MGR0 = new RegExp(`^(${C_SEQ})?${V_SEQ}${C_SEQ}`);
const MEQ1 = new RegExp(`^(${C_SEQ})?${V_SEQ}${C_SEQ}(${V_SEQ})?$`);
const MGR1 = new RegExp(`^(${C_SEQ})?${V_SEQ}${C_SEQ}${V_SEQ}${C_SEQ}`);
const S_VOWEL = new RegExp(`^(${C_SEQ})?${VOWEL}`);
const END_DOUBLE_CONSONANT = new RegExp(`([^aeiouylsz])\\1$`);
const END_CVC = new RegExp(`^${C_SEQ}${VOWEL}[^aeiouwxy]$`);

export function porterStem(input: string): string {
  let w = input.toLowerCase();
  if (w.length < 3 || !/^[a-z]+$/.test(w)) {
    return w;
  }

  let firstCharWasY = false;
  if (w[0] === "y") {
    firstCharWasY = true;
    w = "Y" + w.slice(1);
  }

  // Step 1a
  if (/^.+?(ss|i)es$/.test(w)) {
    w = w.replace(/^(.+?)(ss|i)es$/, "$1$2");
  } else if (/^.+?[^s]s$/.test(w)) {
    w = w.replace(/^(.+?)([^s])s$/, "$1$2");
  }

  // Step 1b
  const eedMatch = /^(.+?)eed$/.exec(w);
  if (eedMatch) {
    if (eedMatch[1] && MGR0.test(eedMatch[1])) {
      w = w.slice(0, -1);
    }
  } else {
    const edIngMatch = /^(.+?)(ed|ing)$/.exec(w);
    const stem = edIngMatch?.[1];
    if (stem && S_VOWEL.test(stem)) {
      w = stem;
      if (/(at|bl|iz)$/.test(w)) {
        w += "e";
      } else if (END_DOUBLE_CONSONANT.test(w)) {
        w = w.slice(0, -1);
      } else if (END_CVC.test(w)) {
        w += "e";
      }
    }
  }

  // Step 1c
  const yMatch = /^(.+?)y$/.exec(w);
  if (yMatch?.[1] && S_VOWEL.test(yMatch[1])) {
    w = yMatch[1] + "i";
  }

  // Step 2
  const step2Match =
    /^(.+?)(ational|tional|enci|anci|izer|bli|alli|entli|eli|ousli|ization|ation|ator|alism|iveness|fulness|ousness|aliti|iviti|biliti|logi)$/.exec(
      w
    );
  const step2Stem = step2Match?.[1];
  const step2Suffix = step2Match?.[2];
  const step2Replacement = step2Suffix ? STEP2_LIST[step2Suffix] : undefined;
  if (step2Stem && step2Replacement !== undefined && MGR0.test(step2Stem)) {
    w = step2Stem + step2Replacement;
  }

  // Step 3
  const step3Match = /^(.+?)(icate|ative|alize|iciti|ical|ful|ness)$/.exec(w);
  const step3Stem = step3Match?.[1];
  const step3Suffix = step3Match?.[2];
  const step3Replacement = step3Suffix ? STEP3_LIST[step3Suffix] : undefined;
  if (step3Stem && step3Replacement !== undefined && MGR0.test(step3Stem)) {
    w = step3Stem + step3Replacement;
  }

  // Step 4
  const step4Match =
    /^(.+?)(al|ance|ence|er|ic|able|ible|ant|ement|ment|ent|ou|ism|ate|iti|ous|ive|ize)$/.exec(
      w
    );
  if (step4Match) {
    if (step4Match[1] && MGR1.test(step4Match[1])) {
      w = step4Match[1];
    }
  } else {
    const ionMatch = /^(.+?)(s|t)(ion)$/.exec(w);
    const ionBase =
      ionMatch?.[1] !== undefined && ionMatch[2] !== undefined
        ? ionMatch[1] + ionMatch[2]
        : undefined;
    if (ionBase && MGR1.test(ionBase)) {
      w = ionBase;
    }
  }

  // Step 5a
  const eMatch = /^(.+?)e$/.exec(w);
  const eStem = eMatch?.[1];
  if (eStem !== undefined) {
    if (MGR1.test(eStem) || (MEQ1.test(eStem) && !END_CVC.test(eStem))) {
      w = eStem;
    }
  }

  // Step 5b
  if (/ll$/.test(w) && MGR1.test(w)) {
    w = w.slice(0, -1);
  }

  if (firstCharWasY) {
    w = "y" + w.slice(1);
  }

  return w;
}

function stripMarkdownNoise(text: string): string {
  return text
    .replace(/```[a-zA-Z0-9_-]*/g, " ")
    .replace(/```/g, " ")
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, " $1 ")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, " $1 ")
    .replace(/https?:\/\/[^\s)>]+/g, " ");
}

function splitCamelCaseSegments(segment: string): string[] {
  return segment
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .split(/\s+/)
    .filter(Boolean);
}

/**
 * Tokenizes an identifier or prose string into stemmed lowercase tokens,
 * splitting camelCase/snake_case/kebab-case into parts plus normalized compound.
 */
export function tokenizeText(text: string): string[] {
  if (!text) return [];
  const cleaned = stripMarkdownNoise(text);
  const rawIdentifiers = cleaned.match(/[A-Za-z0-9]+(?:[_-][A-Za-z0-9]+)*/g);
  if (!rawIdentifiers) return [];

  const tokens: string[] = [];

  for (const ident of rawIdentifiers) {
    const delimiterParts = ident.split(/[_-]+/).filter(Boolean);
    const subParts: string[] = [];
    for (const part of delimiterParts) {
      subParts.push(...splitCamelCaseSegments(part));
    }

    for (const part of subParts) {
      const lower = part.toLowerCase();
      if (lower.length < 2 || STOPWORDS.has(lower)) {
        continue;
      }
      tokens.push(porterStem(lower));
    }

    if (subParts.length > 1) {
      const compound = subParts.join("").toLowerCase();
      if (compound.length >= 2 && !STOPWORDS.has(compound)) {
        tokens.push(compound);
      }
    }
  }

  return tokens;
}

export function indexDocumentTokens(
  fields: SearchableDocFields,
  maxTokens = 250
): IndexedSearchToken[] {
  const scoreByToken = new Map<string, number>();

  for (const [fieldKey, weight] of Object.entries(FIELD_WEIGHTS) as Array<
    [keyof SearchableDocFields, number]
  >) {
    const raw = fields[fieldKey];
    if (!raw) continue;

    const tfMap = new Map<string, number>();
    for (const token of tokenizeText(raw)) {
      tfMap.set(token, (tfMap.get(token) ?? 0) + 1);
    }

    for (const [token, tf] of tfMap) {
      const fieldScore = weight * (1 + Math.log(tf));
      scoreByToken.set(token, (scoreByToken.get(token) ?? 0) + fieldScore);
    }
  }

  return Array.from(scoreByToken.entries())
    .map(([token, score]) => ({
      token,
      score: Math.round(score * 1_000_000) / 1_000_000,
    }))
    .sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      return a.token < b.token ? -1 : a.token > b.token ? 1 : 0;
    })
    .slice(0, maxTokens);
}

export function escapeLikePattern(raw: string): string {
  return raw.replace(/\\/g, "\\\\").replace(/%/g, "\\%").replace(/_/g, "\\_");
}

export function incrementPrefixUpperBound(prefix: string): string {
  for (let i = prefix.length - 1; i >= 0; i -= 1) {
    const code = prefix.charCodeAt(i);
    if (code < 0xffff) {
      return prefix.slice(0, i) + String.fromCharCode(code + 1);
    }
  }
  return `${prefix}\uffff`;
}

export function parseSearchQuery(rawQuery: string): ParsedSearchQuery {
  const trimmed = rawQuery.trim();
  const escapedLikePattern = `%${escapeLikePattern(trimmed)}%`;

  if (!trimmed) {
    return {
      raw: rawQuery,
      exactTokens: [],
      isSymbolOnly: false,
      escapedLikePattern,
    };
  }

  const allTokens = tokenizeText(trimmed);
  const exactTokens = Array.from(new Set(allTokens));

  let trailingPrefix: PrefixRange | undefined;
  const endsWithWhitespace = /\s$/.test(rawQuery);
  if (!endsWithWhitespace) {
    const lastWordMatch = trimmed.match(/([A-Za-z0-9_-]+)$/);
    const lastWord = lastWordMatch?.[1];
    if (lastWord) {
      const delimiterParts = lastWord.split(/[_-]+/).filter(Boolean);
      const subParts: string[] = [];
      for (const part of delimiterParts) {
        subParts.push(...splitCamelCaseSegments(part));
      }
      const stemmedParts = subParts
        .map((p) => p.toLowerCase())
        .filter((p) => p.length >= 2 && !STOPWORDS.has(p))
        .map((p) => porterStem(p));
      const lastTokens = tokenizeText(lastWord);
      const lastToken =
        stemmedParts[stemmedParts.length - 1] ??
        lastTokens[lastTokens.length - 1];
      if (lastToken && lastToken.length >= 2) {
        trailingPrefix = {
          lower: lastToken,
          upper: incrementPrefixUpperBound(lastToken),
        };
      }
    }
  }

  const isSymbolOnly = exactTokens.length === 0 && !trailingPrefix;

  return {
    raw: rawQuery,
    exactTokens,
    trailingPrefix,
    isSymbolOnly,
    escapedLikePattern,
  };
}

const TYPED_QUERY_PREFIX_MAP: Record<string, KbEntryType> = {
  task: "task",
  tasks: "task",
  concept: "concept",
  concepts: "concept",
  ref: "reference",
  reference: "reference",
  references: "reference",
  glossary: "glossary",
  gloss: "glossary",
};

/**
 * Extracts an optional leading type filter (`ref: ip route`, `task: gateway`,
 * `concept: route`, `glossary: lacp`) from a KB search string.
 */
export function parseTypedKbQuery(rawQuery: string): {
  entryTypeFilter?: KbEntryType;
  textQuery: string;
} {
  const trimmed = rawQuery.trim();
  const match = /^([a-zA-Z]+):\s*(.*)$/.exec(trimmed);
  if (match?.[1]) {
    const mapped = TYPED_QUERY_PREFIX_MAP[match[1].toLowerCase()];
    if (mapped) {
      return {
        entryTypeFilter: mapped,
        textQuery: (match[2] ?? "").trim(),
      };
    }
  }
  return { textQuery: trimmed };
}
