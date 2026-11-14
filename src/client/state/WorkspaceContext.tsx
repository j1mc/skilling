import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from "react";
import type { PublicSettings, WorkspaceOverview } from "../../shared/contracts.js";
import { getOverview, getSettings } from "../api/client.js";

interface WorkspaceContextValue {
  settings: PublicSettings | null;
  overview: WorkspaceOverview | null;
  isLoading: boolean;
  error: string | null;
  refreshAll: () => Promise<void>;
  applySettings: (next: PublicSettings) => void;
}

const WorkspaceContext = createContext<WorkspaceContextValue | null>(null);

export function WorkspaceProvider({ children }: { children: ReactNode }) {
  const [settings, setSettings] = useState<PublicSettings | null>(null);
  const [overview, setOverview] = useState<WorkspaceOverview | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const refreshAll = useCallback(async () => {
    try {
      setError(null);
      const [nextSettings, nextOverview] = await Promise.all([
        getSettings(),
        getOverview(),
      ]);
      setSettings(nextSettings);
      setOverview(nextOverview);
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
      void refreshAll();
    },
    [refreshAll]
  );

  const value = useMemo<WorkspaceContextValue>(
    () => ({
      settings,
      overview,
      isLoading,
      error,
      refreshAll,
      applySettings,
    }),
    [settings, overview, isLoading, error, refreshAll, applySettings]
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
