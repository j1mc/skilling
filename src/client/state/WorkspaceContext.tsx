import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import type {
  AstryxThemeSlug,
  ColorMode,
  PublicSettings,
  WorkspaceOverview,
} from "../../shared/contracts.js";
import { getOverview, getSettings } from "../api/client.js";
import {
  readCachedAppearance,
  writeCachedAppearance,
} from "../themeCatalog.js";

interface WorkspaceContextValue {
  settings: PublicSettings | null;
  overview: WorkspaceOverview | null;
  themeSlug: AstryxThemeSlug;
  colorMode: ColorMode;
  isLoading: boolean;
  error: string | null;
  refreshVersion: number;
  refreshAll: () => Promise<void>;
  applySettings: (next: PublicSettings) => void;
  setAppearance: (patch: {
    themeSlug?: AstryxThemeSlug;
    colorMode?: ColorMode;
  }) => void;
}

const WorkspaceContext = createContext<WorkspaceContextValue | null>(null);

export function WorkspaceProvider({ children }: { children: ReactNode }) {
  const [settings, setSettings] = useState<PublicSettings | null>(null);
  const [overview, setOverview] = useState<WorkspaceOverview | null>(null);
  const [appearance, setAppearanceState] = useState<{
    themeSlug: AstryxThemeSlug;
    colorMode: ColorMode;
  }>(() => readCachedAppearance());
  const appearanceRef = useRef(appearance);
  appearanceRef.current = appearance;
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [refreshVersion, setRefreshVersion] = useState(0);

  const refreshAll = useCallback(async () => {
    try {
      setError(null);
      const [nextSettings, nextOverview] = await Promise.all([
        getSettings(),
        getOverview(),
      ]);
      setSettings(nextSettings);
      setOverview(nextOverview);
      setRefreshVersion((v) => v + 1);
      const nextAppearance = {
        themeSlug: nextSettings.themeSlug,
        colorMode: nextSettings.colorMode,
      };
      setAppearanceState(nextAppearance);
      writeCachedAppearance(
        nextAppearance.themeSlug,
        nextAppearance.colorMode
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to load workspace");
    } finally {
      setIsLoading(false);
    }
  }, []);

  useEffect(() => {
    void refreshAll();
  }, [refreshAll]);

  const applySettings = useCallback(
    (next: PublicSettings) => {
      setSettings(next);
      const nextAppearance = {
        themeSlug: next.themeSlug,
        colorMode: next.colorMode,
      };
      setAppearanceState(nextAppearance);
      writeCachedAppearance(
        nextAppearance.themeSlug,
        nextAppearance.colorMode
      );
      void refreshAll();
    },
    [refreshAll]
  );

  const setAppearance = useCallback(
    (patch: { themeSlug?: AstryxThemeSlug; colorMode?: ColorMode }) => {
      const prev = appearanceRef.current;
      const next = {
        themeSlug: patch.themeSlug ?? prev.themeSlug,
        colorMode: patch.colorMode ?? prev.colorMode,
      };
      appearanceRef.current = next;
      setAppearanceState(next);
      writeCachedAppearance(next.themeSlug, next.colorMode);
    },
    []
  );

  const value = useMemo<WorkspaceContextValue>(
    () => ({
      settings,
      overview,
      themeSlug: appearance.themeSlug,
      colorMode: appearance.colorMode,
      isLoading,
      error,
      refreshVersion,
      refreshAll,
      applySettings,
      setAppearance,
    }),
    [
      settings,
      overview,
      appearance.themeSlug,
      appearance.colorMode,
      isLoading,
      error,
      refreshVersion,
      refreshAll,
      applySettings,
      setAppearance,
    ]
  );

  return (
    <WorkspaceContext.Provider value={value}>
      {children}
    </WorkspaceContext.Provider>
  );
}

export function useWorkspace(): WorkspaceContextValue {
  const ctx = useContext(WorkspaceContext);
  if (!ctx) {
    throw new Error("useWorkspace must be used inside WorkspaceProvider");
  }
  return ctx;
}
