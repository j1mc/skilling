import type { KbEntrySubtype, KbEntryType } from "../../../shared/contracts.js";

export type KbTokenColor =
  | "default"
  | "red"
  | "orange"
  | "yellow"
  | "green"
  | "teal"
  | "cyan"
  | "blue"
  | "purple"
  | "pink"
  | "gray";

const ENTRY_TYPE_LABELS: Record<KbEntryType, string> = {
  task: "Task",
  concept: "Concept",
  reference: "Reference",
  glossary: "Glossary",
};

const ENTRY_TYPE_COLORS: Record<KbEntryType, KbTokenColor> = {
  task: "green",
  concept: "purple",
  reference: "blue",
  glossary: "teal",
};

const SUBTYPE_LABELS: Record<KbEntrySubtype, string> = {
  troubleshooting: "Troubleshooting",
  procedure: "Procedure",
  command: "Command",
  config_file: "Config file",
  lookup_table: "Lookup table",
};

const CIRCLED_DIGITS = [
  "①",
  "②",
  "③",
  "④",
  "⑤",
  "⑥",
  "⑦",
  "⑧",
  "⑨",
  "⑩",
  "⑪",
  "⑫",
  "⑬",
  "⑭",
  "⑮",
  "⑯",
  "⑰",
  "⑱",
  "⑲",
  "⑳",
];

export function entryTypeLabel(
  entryType: KbEntryType,
  subtype?: KbEntrySubtype | null
): string {
  const base = ENTRY_TYPE_LABELS[entryType];
  if (subtype && SUBTYPE_LABELS[subtype]) {
    return `${base} · ${SUBTYPE_LABELS[subtype]}`;
  }
  return base;
}

export function entryTypeColor(entryType: KbEntryType): KbTokenColor {
  return ENTRY_TYPE_COLORS[entryType];
}

export function subtypeLabel(subtype: KbEntrySubtype | null): string {
  return subtype ? SUBTYPE_LABELS[subtype] : "";
}

export function confidencePercent(confidence: number): string {
  const pct = Math.max(0, Math.min(100, Math.round(confidence * 100)));
  return `Confidence ${pct}%`;
}

export function confidenceColor(confidence: number): KbTokenColor {
  if (confidence >= 0.8) return "green";
  if (confidence >= 0.6) return "yellow";
  return "orange";
}

export function circledNumber(marker: number): string {
  if (marker >= 1 && marker <= CIRCLED_DIGITS.length) {
    return CIRCLED_DIGITS[marker - 1]!;
  }
  return `(${marker})`;
}
