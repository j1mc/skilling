import {
  forwardRef,
  useCallback,
  useEffect,
  useRef,
  useState,
  type ComponentProps,
} from "react";
import {
  BrowserRouter,
  Link,
  Navigate,
  Route,
  Routes,
  useLocation,
} from "react-router-dom";
import { LinkProvider } from "@astryxdesign/core/Link";
import { Theme, type DefinedTheme } from "@astryxdesign/core/theme";
import { ToastViewport } from "@astryxdesign/core/Toast";
import {
  AcademicCapIcon,
  BookOpenIcon,
  RectangleStackIcon,
} from "@heroicons/react/24/outline";
import { defaultThemeSlug, themes } from "../../astryx-themes.js";
import {
  getValidAccessToken,
  isCognitoAuthEnabled,
  isCognitoConfigComplete,
  resolveCognitoConfig,
  startCognitoLogin,
  subscribeAuthState,
} from "./auth/cognitoAuth.js";
import {
  AuthCallbackPage,
  CognitoAuthGateView,
} from "./pages/AuthCallbackPage.js";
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
  const activeTheme =
    themeRegistry[activeSlug] ?? themeRegistry[defaultThemeSlug];
  const colorMode = settings?.colorMode ?? "system";

  return (
    <Theme theme={activeTheme} mode={colorMode}>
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
                  description="Topic persisted cleanly. Interactive diagnostic placement, one-question Socratic turns, and session close extraction run over streaming SSE."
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
                  description="Phase 4 adds subskill cohort graduation, AI synthesis with edit preservation, search indexing, revision history, and Markdown export."
                  icon={BookOpenIcon}
                />
              }
            />
            <Route path="/settings" element={<SettingsPage />} />
            <Route path="/auth/callback" element={<Navigate to="/" replace />} />
            <Route path="*" element={<DashboardPage />} />
          </Routes>
        </AppShellFrame>
      </ToastViewport>
    </Theme>
  );
}

type AuthGateStatus = "checking" | "unauthenticated" | "authenticated";

function AuthBoundary() {
  const location = useLocation();
  const cognitoEnabled = isCognitoAuthEnabled();
  const [authStatus, setAuthStatus] = useState<AuthGateStatus>(
    cognitoEnabled ? "checking" : "authenticated"
  );
  const [authError, setAuthError] = useState<string | null>(null);
  const [sessionNotice, setSessionNotice] = useState<string | null>(null);
  const [isRedirecting, setIsRedirecting] = useState(false);
  const autoRedirectedRef = useRef(false);
  const hadAuthenticatedSessionRef = useRef(false);

  const isCallbackRoute = location.pathname === "/auth/callback";

  const syncSession = useCallback(async () => {
    if (!cognitoEnabled) {
      setAuthStatus("authenticated");
      return;
    }
    try {
      const token = await getValidAccessToken();
      if (token) {
        hadAuthenticatedSessionRef.current = true;
        autoRedirectedRef.current = true;
        setSessionNotice(null);
        setAuthStatus("authenticated");
      } else {
        if (hadAuthenticatedSessionRef.current) {
          setSessionNotice(
            "Your session expired or could not be verified. Sign in again to continue."
          );
        }
        setAuthStatus("unauthenticated");
      }
    } catch {
      if (hadAuthenticatedSessionRef.current) {
        setSessionNotice(
          "Your session expired or could not be verified. Sign in again to continue."
        );
      }
      setAuthStatus("unauthenticated");
    }
  }, [cognitoEnabled]);

  useEffect(() => {
    if (!cognitoEnabled || isCallbackRoute) {
      return;
    }
    void syncSession();
    return subscribeAuthState(() => {
      void syncSession();
    });
  }, [cognitoEnabled, isCallbackRoute, syncSession]);

  const handleManualLogin = useCallback(() => {
    setIsRedirecting(true);
    setAuthError(null);
    const returnTo = `${location.pathname}${location.search}`;
    void startCognitoLogin({ returnTo }).catch((err) => {
      setAuthError(
        err instanceof Error ? err.message : "Could not start Cognito sign-in."
      );
      setIsRedirecting(false);
    });
  }, [location.pathname, location.search]);

  useEffect(() => {
    if (
      !cognitoEnabled ||
      isCallbackRoute ||
      authStatus !== "unauthenticated" ||
      autoRedirectedRef.current ||
      hadAuthenticatedSessionRef.current
    ) {
      return;
    }

    const config = resolveCognitoConfig();
    if (!isCognitoConfigComplete(config)) {
      setAuthError(
        "Cognito authentication is enabled, but VITE_COGNITO_DOMAIN or VITE_COGNITO_CLIENT_ID is missing."
      );
      return;
    }

    const returnTo = `${location.pathname}${location.search}`;
    const timer = setTimeout(() => {
      autoRedirectedRef.current = true;
      setIsRedirecting(true);
      void startCognitoLogin({ returnTo }).catch((err) => {
        setAuthError(
          err instanceof Error
            ? err.message
            : "Could not start Cognito sign-in."
        );
        setIsRedirecting(false);
      });
    }, 0);

    return () => clearTimeout(timer);
  }, [
    authStatus,
    cognitoEnabled,
    isCallbackRoute,
    location.pathname,
    location.search,
  ]);

  const themeRegistry = themes as Record<string, DefinedTheme>;
  const defaultTheme = themeRegistry[defaultThemeSlug];

  if (isCallbackRoute) {
    return (
      <Theme theme={defaultTheme} mode="system">
        <ToastViewport position="bottomEnd" maxVisible={3}>
          <AuthCallbackPage
            onAuthenticated={() => {
              hadAuthenticatedSessionRef.current = true;
              autoRedirectedRef.current = true;
              setSessionNotice(null);
              setAuthStatus("authenticated");
            }}
          />
        </ToastViewport>
      </Theme>
    );
  }

  if (cognitoEnabled && authStatus !== "authenticated") {
    return (
      <Theme theme={defaultTheme} mode="system">
        <ToastViewport position="bottomEnd" maxVisible={3}>
          <CognitoAuthGateView
            status={authStatus}
            configError={authError}
            sessionNotice={sessionNotice}
            isRedirecting={isRedirecting}
            onSignIn={handleManualLogin}
          />
        </ToastViewport>
      </Theme>
    );
  }

  return (
    <WorkspaceProvider>
      <ThemedRoutes />
    </WorkspaceProvider>
  );
}

export function App() {
  return (
    <BrowserRouter>
      <LinkProvider component={RouterLink}>
        <AuthBoundary />
      </LinkProvider>
    </BrowserRouter>
  );
}
