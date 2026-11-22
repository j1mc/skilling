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
  useParams,
} from "react-router-dom";
import { LinkProvider } from "@astryxdesign/core/Link";
import { Theme } from "@astryxdesign/core/theme";
import { ToastViewport } from "@astryxdesign/core/Toast";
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
import { KbEntryPage } from "./pages/KbEntryPage.js";
import { KbTopicHubPage } from "./pages/KbTopicHubPage.js";
import { KnowledgebasePage } from "./pages/KnowledgebasePage.js";
import { LearnLandingPage } from "./pages/LearnLandingPage.js";
import { ReviewDeckPage } from "./pages/ReviewDeckPage.js";
import { ReviewStudyPage } from "./pages/ReviewStudyPage.js";
import { SettingsPage } from "./pages/SettingsPage.js";
import { SocraticStudioPage } from "./pages/SocraticStudioPage.js";
import { AppShellFrame } from "./shell/AppShellFrame.js";
import { useWorkspace, WorkspaceProvider } from "./state/WorkspaceContext.js";
import {
  readCachedAppearance,
  resolveEffectiveColorMode,
  resolveThemeDefinition,
} from "./themeCatalog.js";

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
  const { themeSlug, colorMode } = useWorkspace();
  const activeTheme = resolveThemeDefinition(themeSlug);
  const effectiveMode = resolveEffectiveColorMode(themeSlug, colorMode);

  return (
    <Theme theme={activeTheme} mode={effectiveMode}>
      <ToastViewport position="bottomEnd" maxVisible={3}>
        <AppShellFrame>
          <Routes>
            <Route path="/" element={<DashboardPage />} />
            <Route path="/learn" element={<LearnLandingPage />} />
            <Route path="/learn/:topicId" element={<SocraticStudioPage />} />
            <Route path="/review" element={<ReviewDeckPage />} />
            <Route path="/review/study" element={<ReviewStudyPage />} />
            <Route path="/kb" element={<KnowledgebasePage />} />
            <Route path="/kb/topics/:topicSlug" element={<KbTopicHubPage />} />
            <Route path="/kb/entry/:slug" element={<KbEntryPage />} />
            <Route path="/kb/:slug" element={<LegacyKbTopicRedirect />} />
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

  const cachedAppearance = readCachedAppearance();
  const cachedTheme = resolveThemeDefinition(cachedAppearance.themeSlug);
  const cachedMode = resolveEffectiveColorMode(
    cachedAppearance.themeSlug,
    cachedAppearance.colorMode
  );

  if (isCallbackRoute) {
    return (
      <Theme theme={cachedTheme} mode={cachedMode}>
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
      <Theme theme={cachedTheme} mode={cachedMode}>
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

function LegacyKbTopicRedirect() {
  const { slug } = useParams<{ slug: string }>();
  if (!slug) {
    return <Navigate to="/kb" replace />;
  }
  return <Navigate to={`/kb/topics/${encodeURIComponent(slug)}`} replace />;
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
