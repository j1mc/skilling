import type { SelectorOptionData } from "@astryxdesign/core/Selector";
import type { DefinedTheme } from "@astryxdesign/core/theme";
import { defaultThemeSlug, themes } from "../../astryx-themes.js";
import {
  ASTRYX_THEME_SLUGS,
  AstryxThemeSlugSchema,
  ColorModeSchema,
  type AstryxThemeSlug,
  type ColorMode,
} from "../shared/contracts.js";

const CACHE_THEME_KEY = "skilling.themeSlug";
const CACHE_COLOR_MODE_KEY = "skilling.colorMode";

interface ThemeMetadataEntry {
  label: string;
  description: string;
  darkOnly?: boolean;
}

const THEME_METADATA: Record<AstryxThemeSlug, ThemeMetadataEntry> = {
  neutral: {
    label: "Neutral",
    description: "Restrained warm grays with Figtree typography (default)",
  },
  stone: {
    label: "Stone",
    description:
      "Warm stone and slate tones with Montserrat and Figtree typography",
  },
  gothic: {
    label: "Gothic",
    description:
      "Deep blue-grays with Manufacturing Consent and Fustat type (dark mode only)",
    darkOnly: true,
  },
  matcha: {
    label: "Matcha",
    description:
      "Earthy botanical greens with Playwrite US Trad and DM Sans typography",
  },
  y2k: {
    label: "Y2K",
    description:
      "Playful retro pop with periwinkle, neon accents, and Poppins typography",
  },
  butter: {
    label: "Butter",
    description:
      "Warm, creamy yellows with friendly blue accents and Sarina & Outfit type",
  },
  chocolate: {
    label: "Chocolate",
    description:
      "Rich brown and caramel palette with Fraunces and Albert Sans typography",
  },
};

function formatFallbackThemeLabel(slug: string): string {
  return slug
    .split("-")
    .map((part) => (part ? part.charAt(0).toUpperCase() + part.slice(1) : ""))
    .join(" ");
}

/** Build dropdown options from the Astryx theme registry in catalog order. */
export function buildThemeSelectorOptions(): SelectorOptionData[] {
  const registered = themes as Record<string, DefinedTheme>;
  const options: SelectorOptionData[] = [];
  const seen = new Set<string>();

  for (const slug of ASTRYX_THEME_SLUGS) {
    if (!registered[slug]) continue;
    seen.add(slug);
    const meta = THEME_METADATA[slug];
    options.push({
      value: slug,
      label: meta.label,
      description: meta.description,
    });
  }

  for (const slug of Object.keys(registered)) {
    if (seen.has(slug)) continue;
    options.push({
      value: slug,
      label: formatFallbackThemeLabel(slug),
    });
  }

  return options;
}

/** Return true for themes whose design tokens only support dark surfaces. */
export function isDarkOnlyTheme(slug: string | null | undefined): boolean {
  return slug === "gothic";
}

/** Resolve a registered Astryx DefinedTheme with fallback to the default theme. */
export function resolveThemeDefinition(
  slug: string | null | undefined
): DefinedTheme {
  const registered = themes as Record<string, DefinedTheme>;
  if (slug && registered[slug]) {
    return registered[slug];
  }
  const fallback =
    registered[defaultThemeSlug] ??
    registered.neutral ??
    Object.values(registered)[0];
  if (!fallback) {
    throw new Error("No Astryx themes registered.");
  }
  return fallback;
}

/** Force dark mode for dark-only themes while preserving user choice otherwise. */
export function resolveEffectiveColorMode(
  slug: string | null | undefined,
  colorMode: ColorMode
): ColorMode {
  return isDarkOnlyTheme(slug) ? "dark" : colorMode;
}

/** Read cached theme and color mode preferences for first-paint rendering. */
export function readCachedAppearance(): {
  themeSlug: AstryxThemeSlug;
  colorMode: ColorMode;
} {
  if (typeof window === "undefined") {
    return { themeSlug: "neutral", colorMode: "system" };
  }
  try {
    const rawSlug = window.localStorage.getItem(CACHE_THEME_KEY);
    const rawMode = window.localStorage.getItem(CACHE_COLOR_MODE_KEY);
    const parsedSlug = AstryxThemeSlugSchema.safeParse(rawSlug);
    const parsedMode = ColorModeSchema.safeParse(rawMode);
    return {
      themeSlug: parsedSlug.success ? parsedSlug.data : "neutral",
      colorMode: parsedMode.success ? parsedMode.data : "system",
    };
  } catch {
    return { themeSlug: "neutral", colorMode: "system" };
  }
}

/** Persist validated appearance preferences to localStorage best-effort. */
export function writeCachedAppearance(
  themeSlug: string,
  colorMode: ColorMode
): void {
  if (typeof window === "undefined") {
    return;
  }
  const parsedSlug = AstryxThemeSlugSchema.safeParse(themeSlug);
  const parsedMode = ColorModeSchema.safeParse(colorMode);
  try {
    window.localStorage.setItem(
      CACHE_THEME_KEY,
      parsedSlug.success ? parsedSlug.data : "neutral"
    );
    window.localStorage.setItem(
      CACHE_COLOR_MODE_KEY,
      parsedMode.success ? parsedMode.data : "system"
    );
  } catch {
    // Ignore storage quota or private-browsing restrictions.
  }
}
