import { forwardRef, type ComponentProps } from "react";
import { BrowserRouter, Link, Route, Routes } from "react-router-dom";
import { LinkProvider } from "@astryxdesign/core/Link";
import { Theme, type DefinedTheme } from "@astryxdesign/core/theme";
import { ToastViewport } from "@astryxdesign/core/Toast";
import {
  AcademicCapIcon,
  BookOpenIcon,
  RectangleStackIcon,
} from "@heroicons/react/24/outline";
import { defaultThemeSlug, themes } from "../../astryx-themes.js";
import { DashboardPage } from "./pages/DashboardPage.js";
import { PhasePlaceholderPage } from "./pages/PhasePlaceholderPage.js";
import { SettingsPage } from "./pages/SettingsPage.js";
import { AppShellFrame } from "./shell/AppShellFrame.js";
import { useWorkspace, WorkspaceProvider } from "./state/WorkspaceContext.js";

type RouterLinkProps = Omit<ComponentProps<typeof Link>, "to"> & {
  href?: string;
  to?: ComponentProps<typeof Link>["to"];
};

const RouterLink = forwardRef<HTMLAnchorElement, RouterLinkProps>(
  function RouterLink({ href, to, ...rest }, ref) {
    return <Link ref={ref} to={to ?? href ?? "/"} {...rest} />;
  }
);

function ThemedRoutes() {
  const { settings } = useWorkspace();
  const themeRegistry = themes as Record<string, DefinedTheme>;
  const activeSlug = settings?.themeSlug ?? defaultThemeSlug;
  const activeTheme = themeRegistry[activeSlug] ?? themeRegistry[defaultThemeSlug];
  const colorMode = settings?.colorMode ?? "system";

  return (
    <Theme theme={activeTheme} mode={colorMode}>
      <BrowserRouter>
        <LinkProvider component={RouterLink}>
          <ToastViewport position="bottomEnd" maxVisible={3}>
            <AppShellFrame>
              <Routes>
                <Route path="/" element={<DashboardPage />} />
                <Route
                  path="/learn"
                  element={
                    <PhasePlaceholderPage
                      title="Socratic Studio"
                      subtitle="Maieutic AI tutoring backed by socratic-tutor and live 0–5 subskill maps."
                      phaseLabel="Phase 2"
                      description="Phase 1 foundation, database schema, and multi-provider LLM adapter are ready. Phase 2 adds the streaming Socratic Studio and live Skill Map panel."
                      icon={AcademicCapIcon}
                    />
                  }
                />
                <Route
                  path="/learn/:topicId"
                  element={
                    <PhasePlaceholderPage
                      title="Socratic Topic Session"
                      subtitle="Resumable multi-session tutoring workspace."
                      phaseLabel="Phase 2"
                      description="Topic persisted in SQLite. Phase 2 unlocks interactive diagnostic placement, one-question Socratic turns, and session close extraction."
                      icon={AcademicCapIcon}
                    />
                  }
                />
                <Route
                  path="/review"
                  element={
                    <PhasePlaceholderPage
                      title="Spaced Repetition Deck"
                      subtitle="Subskill cohorts and FSRS v4.5 spaced-repetition review."
                      phaseLabel="Phase 3"
                      description="Phase 3 adds post-session transcript flashcard extraction, the curation drawer, and keyboard-driven FSRS review study mode."
                      icon={RectangleStackIcon}
                    />
                  }
                />
                <Route
                  path="/kb"
                  element={
                    <PhasePlaceholderPage
                      title="Topic Knowledgebase"
                      subtitle="Living hierarchical documentation synthesized from graduated subskill cohorts."
                      phaseLabel="Phase 4"
                      description="Phase 4 adds subskill cohort graduation, AI synthesis with edit preservation, FTS5 search, revision history, and Markdown export."
                      icon={BookOpenIcon}
                    />
                  }
                />
                <Route path="/settings" element={<SettingsPage />} />
                <Route path="*" element={<DashboardPage />} />
              </Routes>
            </AppShellFrame>
          </ToastViewport>
        </LinkProvider>
      </BrowserRouter>
    </Theme>
  );
}

export function App() {
  return (
    <WorkspaceProvider>
      <ThemedRoutes />
    </WorkspaceProvider>
  );
}
