import { useEffect, useState } from "react";
import { Navigate, useLocation, useNavigate } from "react-router-dom";
import { Banner } from "@astryxdesign/core/Banner";
import { Button } from "@astryxdesign/core/Button";
import { Card } from "@astryxdesign/core/Card";
import { Center } from "@astryxdesign/core/Center";
import { Heading } from "@astryxdesign/core/Heading";
import { Icon } from "@astryxdesign/core/Icon";
import { HStack, VStack } from "@astryxdesign/core/Layout";
import { Spinner } from "@astryxdesign/core/Spinner";
import { Text } from "@astryxdesign/core/Text";
import { ShieldCheckIcon } from "@heroicons/react/24/outline";
import {
  completeCognitoCallback,
  isCognitoAuthEnabled,
  startCognitoLogin,
} from "../auth/cognitoAuth.js";

export interface AuthCallbackPageProps {
  onAuthenticated?: () => void;
}

export function AuthCallbackPage({ onAuthenticated }: AuthCallbackPageProps) {
  const location = useLocation();
  const navigate = useNavigate();
  const [error, setError] = useState<string | null>(null);
  const [isRestarting, setIsRestarting] = useState(false);

  const cognitoEnabled = isCognitoAuthEnabled();

  useEffect(() => {
    if (!cognitoEnabled) {
      return;
    }

    let cancelled = false;
    void completeCognitoCallback(location.search)
      .then((result) => {
        if (cancelled) return;
        onAuthenticated?.();
        navigate(result.returnTo, { replace: true });
      })
      .catch((err) => {
        if (cancelled) return;
        setError(
          err instanceof Error ? err.message : "Could not complete sign-in."
        );
      });

    return () => {
      cancelled = true;
    };
  }, [cognitoEnabled, location.search, navigate, onAuthenticated]);

  if (!cognitoEnabled) {
    return <Navigate to="/" replace />;
  }

  async function handleRestartSignIn() {
    setIsRestarting(true);
    try {
      await startCognitoLogin({ returnTo: "/" });
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Could not start Cognito sign-in."
      );
      setIsRestarting(false);
    }
  }

  return (
    <Center axis="both" minHeight="100vh" padding={6}>
      <Card padding={8} width="100%" maxWidth={420}>
        <VStack gap={4} hAlign="stretch">
          <HStack gap={2} vAlign="center" hAlign="center">
            <Icon icon={ShieldCheckIcon} size="lg" color="accent" />
            <Heading level={1}>Skilling</Heading>
          </HStack>

          {error ? (
            <VStack gap={4} hAlign="stretch">
              <Banner
                status="error"
                collapsible={false}
                title="Sign-in failed"
                description={error}
              />
              <Button
                label="Try sign-in again"
                variant="primary"
                isLoading={isRestarting}
                onClick={() => void handleRestartSignIn()}
              />
            </VStack>
          ) : (
            <VStack gap={3} hAlign="center">
              <Spinner size="lg" label="Completing Cognito sign-in..." />
              <Text type="supporting" color="secondary">
                Verifying authorization code and initializing your session.
              </Text>
            </VStack>
          )}
        </VStack>
      </Card>
    </Center>
  );
}

export interface CognitoAuthGateViewProps {
  status: "checking" | "unauthenticated";
  configError: string | null;
  sessionNotice?: string | null;
  isRedirecting: boolean;
  onSignIn: () => void;
}

export function CognitoAuthGateView({
  status,
  configError,
  sessionNotice,
  isRedirecting,
  onSignIn,
}: CognitoAuthGateViewProps) {
  return (
    <Center axis="both" minHeight="100vh" padding={6}>
      <Card padding={8} width="100%" maxWidth={420}>
        <VStack gap={4} hAlign="stretch">
          <HStack gap={2} vAlign="center" hAlign="center">
            <Icon icon={ShieldCheckIcon} size="lg" color="accent" />
            <Heading level={1}>Skilling</Heading>
          </HStack>

          {configError ? (
            <Banner
              status="error"
              collapsible={false}
              title="Authentication configuration error"
              description={configError}
            />
          ) : (
            <VStack gap={4} hAlign="center">
              {sessionNotice ? (
                <Banner
                  status="warning"
                  collapsible={false}
                  title="Session ended"
                  description={sessionNotice}
                />
              ) : null}
              {status === "checking" || isRedirecting ? (
                <Spinner
                  size="lg"
                  label={
                    status === "checking"
                      ? "Checking session..."
                      : "Redirecting to Cognito sign-in..."
                  }
                />
              ) : null}
              <Text type="supporting" color="secondary">
                Protected by Amazon Cognito PKCE and TOTP MFA.
              </Text>
              {status === "unauthenticated" ? (
                <Button
                  label="Sign in with Cognito"
                  variant="primary"
                  isLoading={isRedirecting}
                  onClick={onSignIn}
                />
              ) : null}
            </VStack>
          )}
        </VStack>
      </Card>
    </Center>
  );
}
