import { useEffect, useState } from "react";
import { Banner } from "@astryxdesign/core/Banner";
import { Button } from "@astryxdesign/core/Button";
import { Divider } from "@astryxdesign/core/Divider";
import { FormLayout } from "@astryxdesign/core/FormLayout";
import { Grid } from "@astryxdesign/core/Grid";
import { Heading } from "@astryxdesign/core/Heading";
import { useMediaQuery } from "@astryxdesign/core/hooks";
import {
  HStack,
  Layout,
  LayoutContent,
  LayoutHeader,
  LayoutPanel,
  StackItem,
  VStack,
} from "@astryxdesign/core/Layout";
import { List, ListItem } from "@astryxdesign/core/List";
import { Section } from "@astryxdesign/core/Section";
import {
  SegmentedControl,
  SegmentedControlItem,
} from "@astryxdesign/core/SegmentedControl";
import { Selector } from "@astryxdesign/core/Selector";
import { StatusDot } from "@astryxdesign/core/StatusDot";
import { Switch } from "@astryxdesign/core/Switch";
import { Tab, TabList } from "@astryxdesign/core/TabList";
import { Text } from "@astryxdesign/core/Text";
import { TextInput } from "@astryxdesign/core/TextInput";
import { useToast } from "@astryxdesign/core/Toast";
import {
  DEFAULT_MODELS_BY_PROVIDER,
  DEFAULT_OPENAI_BASE_URL,
  type ColorMode,
  type LLMProviderId,
  type ProviderKeyStatus,
  type RetentionPreset,
  type TestLLMResult,
} from "../../shared/contracts.js";
import { themes } from "../../../astryx-themes.js";
import { testLLMConnection, updateSettings } from "../api/client.js";
import { useWorkspace } from "../state/WorkspaceContext.js";

type SettingsSection = "ai" | "retention" | "appearance";

const SECTIONS: Array<{ id: SettingsSection; label: string }> = [
  { id: "ai", label: "AI Provider" },
  { id: "retention", label: "Retention & Mastery" },
  { id: "appearance", label: "Appearance" },
];

function buildProviderOptions(cloudMode: boolean) {
  return [
    {
      value: "bedrock",
      label: "Amazon Bedrock (IAM Role)",
      description:
        "Regional inference profiles via AWS IAM (Converse + 1h prompt cache)",
    },
    {
      value: "gemini",
      label: "Google Gemini (@google/genai)",
      description: "Recommended for Socratic dialogue & knowledge synthesis",
    },
    {
      value: "anthropic",
      label: "Anthropic Claude",
      description: "Claude models via @anthropic-ai/sdk",
    },
    {
      value: "openai_compatible",
      label: cloudMode
        ? "OpenAI-Compatible HTTPS API"
        : "OpenAI / Local Ollama",
      description: cloudMode
        ? "Allowlisted OpenAI-compatible HTTPS endpoints"
        : "Any OpenAI-compatible API endpoint",
    },
  ];
}

function formatLocalSource(source: ProviderKeyStatus["source"]): string {
  if (source === "db") return "saved in local database";
  if (source === "ssm") return "loaded from SSM";
  if (source === "iam") return "IAM role";
  return "loaded from environment";
}

function keyStatusBanner(
  status: ProviderKeyStatus | undefined,
  providerLabel: string
): { type: "success" | "warning"; message: string } | undefined {
  if (!status || !status.configured) {
    return {
      type: "warning",
      message: `No ${providerLabel} key configured yet.`,
    };
  }
  return {
    type: "success",
    message: `Configured (${status.hint ?? "present"}, ${formatLocalSource(status.source)}). Leave blank to keep existing key.`,
  };
}

export function SettingsPage() {
  const isNarrow = useMediaQuery("(max-width: 768px)");
  const { settings, applySettings } = useWorkspace();
  const toast = useToast();

  const isCloud = settings?.cloudMode === true;

  const [activeSection, setActiveSection] = useState<SettingsSection>("ai");
  const [llmProvider, setLlmProvider] = useState<LLMProviderId>("gemini");
  const [llmModel, setLlmModel] = useState(DEFAULT_MODELS_BY_PROVIDER.gemini);
  const [fallbackProvider, setFallbackProvider] = useState<"none" | LLMProviderId>(
    "none"
  );
  const [fallbackModel, setFallbackModel] = useState("");
  const [openaiBaseUrl, setOpenaiBaseUrl] = useState(DEFAULT_OPENAI_BASE_URL);
  const [retentionPreset, setRetentionPreset] =
    useState<RetentionPreset>("standard");
  const [autoCommitCards, setAutoCommitCards] = useState(false);
  const [themeSlug, setThemeSlug] = useState("neutral");
  const [colorMode, setColorMode] = useState<ColorMode>("system");

  const [geminiKeyInput, setGeminiKeyInput] = useState("");
  const [anthropicKeyInput, setAnthropicKeyInput] = useState("");
  const [openaiKeyInput, setOpenaiKeyInput] = useState("");

  const [isSaving, setIsSaving] = useState(false);
  const [isTesting, setIsTesting] = useState(false);
  const [testResult, setTestResult] = useState<TestLLMResult | null>(null);

  useEffect(() => {
    if (!settings) return;
    setLlmProvider(settings.llmProvider);
    setLlmModel(settings.llmModel);
    setFallbackProvider(settings.fallbackProvider ?? "none");
    setFallbackModel(settings.fallbackModel ?? "");
    setOpenaiBaseUrl(settings.openaiBaseUrl);
    setRetentionPreset(settings.retentionPreset);
    setAutoCommitCards(settings.autoCommitCards ?? false);
    setThemeSlug(settings.themeSlug);
    setColorMode(settings.colorMode);
  }, [settings]);

  const providerOptions = buildProviderOptions(isCloud);
  const fallbackOptions = [
    {
      value: "none",
      label: "None (disable automatic failover)",
      description: "Only invoke the active provider",
    },
    ...providerOptions,
  ];

  const allowedOpenaiUrls =
    settings?.allowedOpenaiBaseUrls && settings.allowedOpenaiBaseUrls.length > 0
      ? settings.allowedOpenaiBaseUrls
      : [DEFAULT_OPENAI_BASE_URL];

  const effectiveOpenaiBaseUrl = isCloud
    ? allowedOpenaiUrls.includes(openaiBaseUrl)
      ? openaiBaseUrl
      : allowedOpenaiUrls[0]
    : openaiBaseUrl.trim() || DEFAULT_OPENAI_BASE_URL;

  function handleProviderChange(nextValue: string) {
    const nextProvider = nextValue as LLMProviderId;
    const prevDefault = DEFAULT_MODELS_BY_PROVIDER[llmProvider];
    setLlmProvider(nextProvider);
    if (!llmModel.trim() || llmModel === prevDefault) {
      setLlmModel(DEFAULT_MODELS_BY_PROVIDER[nextProvider]);
    }
    setTestResult(null);
  }

  function handleFallbackProviderChange(nextValue: string) {
    if (nextValue === "none") {
      setFallbackProvider("none");
      setFallbackModel("");
      return;
    }
    const nextProvider = nextValue as LLMProviderId;
    const prevDefault =
      fallbackProvider !== "none"
        ? DEFAULT_MODELS_BY_PROVIDER[fallbackProvider]
        : "";
    setFallbackProvider(nextProvider);
    if (!fallbackModel.trim() || fallbackModel === prevDefault) {
      setFallbackModel(DEFAULT_MODELS_BY_PROVIDER[nextProvider]);
    }
  }

  async function handleSave() {
    setIsSaving(true);
    try {
      const apiKeys: {
        gemini?: string | null;
        anthropic?: string | null;
        openaiCompatible?: string | null;
      } = {};
      if (!isCloud) {
        if (geminiKeyInput.trim()) apiKeys.gemini = geminiKeyInput.trim();
        if (anthropicKeyInput.trim())
          apiKeys.anthropic = anthropicKeyInput.trim();
        if (openaiKeyInput.trim())
          apiKeys.openaiCompatible = openaiKeyInput.trim();
      }

      const updated = await updateSettings({
        llmProvider,
        llmModel: llmModel.trim() || DEFAULT_MODELS_BY_PROVIDER[llmProvider],
        fallbackProvider:
          fallbackProvider === "none" ? null : fallbackProvider,
        fallbackModel:
          fallbackProvider === "none"
            ? null
            : fallbackModel.trim() ||
              DEFAULT_MODELS_BY_PROVIDER[fallbackProvider],
        openaiBaseUrl: effectiveOpenaiBaseUrl,
        retentionPreset,
        autoCommitCards,
        themeSlug,
        colorMode,
        apiKeys:
          !isCloud && Object.keys(apiKeys).length > 0 ? apiKeys : undefined,
      });

      applySettings(updated);
      setGeminiKeyInput("");
      setAnthropicKeyInput("");
      setOpenaiKeyInput("");
      toast({
        body: "Settings saved",
        uniqueID: "settings-saved",
      });
    } catch (err) {
      toast({
        type: "error",
        body: err instanceof Error ? err.message : "Failed to save settings",
        uniqueID: "settings-save-error",
      });
    } finally {
      setIsSaving(false);
    }
  }

  async function handleClearKey(
    providerField: "gemini" | "anthropic" | "openaiCompatible",
    label: string
  ) {
    setIsSaving(true);
    try {
      const updated = await updateSettings({
        apiKeys: { [providerField]: null },
      });
      applySettings(updated);
      toast({
        body: `Cleared stored ${label} key`,
        uniqueID: "settings-key-cleared",
      });
    } catch (err) {
      toast({
        type: "error",
        body: err instanceof Error ? err.message : "Could not clear key",
        uniqueID: "settings-key-clear-error",
      });
    } finally {
      setIsSaving(false);
    }
  }

  async function handleTestConnection() {
    setIsTesting(true);
    setTestResult(null);
    try {
      const activeOverrideKey =
        isCloud || llmProvider === "bedrock"
          ? ""
          : llmProvider === "gemini"
            ? geminiKeyInput.trim()
            : llmProvider === "anthropic"
              ? anthropicKeyInput.trim()
              : openaiKeyInput.trim();

      const result = await testLLMConnection({
        provider: llmProvider,
        model: llmModel.trim() || DEFAULT_MODELS_BY_PROVIDER[llmProvider],
        baseUrl:
          llmProvider === "openai_compatible"
            ? effectiveOpenaiBaseUrl
            : undefined,
        apiKey: activeOverrideKey || undefined,
      });
      setTestResult(result);
    } catch (err) {
      setTestResult({
        ok: false,
        provider: llmProvider,
        model: llmModel,
        latencyMs: 0,
        message: err instanceof Error ? err.message : "Connection test failed",
      });
    } finally {
      setIsTesting(false);
    }
  }

  const themeOptions = Object.keys(themes).map((slug) => ({
    value: slug,
    label: slug.charAt(0).toUpperCase() + slug.slice(1),
  }));

  const cloudCredentialRows: Array<{
    id: string;
    label: string;
    description: string;
    status: ProviderKeyStatus | undefined;
  }> = [
    {
      id: "bedrock",
      label: "Amazon Bedrock",
      description: "Authenticated via Lambda IAM execution role",
      status: settings?.keys.bedrock,
    },
    {
      id: "gemini",
      label: "Google Gemini",
      description: "SSM: /skilling/prod/providers/gemini/api-key",
      status: settings?.keys.gemini,
    },
    {
      id: "anthropic",
      label: "Anthropic Claude",
      description: "SSM: /skilling/prod/providers/anthropic/api-key",
      status: settings?.keys.anthropic,
    },
    {
      id: "openaiCompatible",
      label: "OpenAI-Compatible",
      description: "SSM: /skilling/prod/providers/openai/api-key",
      status: settings?.keys.openaiCompatible,
    },
  ];

  const localKeyFields: Array<{
    field: "gemini" | "anthropic" | "openaiCompatible";
    label: string;
    placeholder: string;
    value: string;
    onChange: (next: string) => void;
    status: ProviderKeyStatus | undefined;
    clearLabel: string;
  }> = [
    {
      field: "gemini",
      label: "Gemini API Key",
      placeholder: "Enter new Gemini API key to save",
      value: geminiKeyInput,
      onChange: setGeminiKeyInput,
      status: settings?.keys.gemini,
      clearLabel: "Gemini",
    },
    {
      field: "anthropic",
      label: "Anthropic API Key",
      placeholder: "Enter new Anthropic API key to save",
      value: anthropicKeyInput,
      onChange: setAnthropicKeyInput,
      status: settings?.keys.anthropic,
      clearLabel: "Anthropic",
    },
    {
      field: "openaiCompatible",
      label: "OpenAI-Compatible API Key",
      placeholder: "Enter API key (optional for localhost Ollama)",
      value: openaiKeyInput,
      onChange: setOpenaiKeyInput,
      status: settings?.keys.openaiCompatible,
      clearLabel: "OpenAI-compatible",
    },
  ];

  return (
    <Layout
      height="fill"
      contentWidth={1200}
      header={
        <LayoutHeader hasDivider>
          <HStack gap={4} vAlign="center" wrap="wrap">
            <StackItem size="fill">
              <VStack gap={1}>
                <Heading level={1}>Settings</Heading>
                <Text type="supporting" color="secondary">
                  Configure AI providers, cohort graduation thresholds, and
                  appearance.
                </Text>
              </VStack>
            </StackItem>
            <Button
              label="Save changes"
              variant="primary"
              isLoading={isSaving}
              onClick={() => void handleSave()}
            />
          </HStack>
        </LayoutHeader>
      }
      start={
        isNarrow ? undefined : (
          <LayoutPanel hasDivider={false} width={240} padding={2}>
            <List density="balanced">
              {SECTIONS.map((sec) => (
                <ListItem
                  key={sec.id}
                  itemKey={sec.id}
                  label={sec.label}
                  isSelected={activeSection === sec.id}
                  onClick={() => setActiveSection(sec.id)}
                />
              ))}
            </List>
          </LayoutPanel>
        )
      }
      content={
        <LayoutContent padding={6}>
          <VStack gap={6}>
            {isNarrow ? (
              <TabList
                value={activeSection}
                onChange={(val) => setActiveSection(val as SettingsSection)}
                hasDivider
              >
                {SECTIONS.map((sec) => (
                  <Tab key={sec.id} value={sec.id} label={sec.label} />
                ))}
              </TabList>
            ) : null}

            {activeSection === "ai" ? (
              <VStack gap={6}>
                <Grid columns={{ minWidth: 280 }} gap={8}>
                  <VStack gap={1}>
                    <Heading level={2}>Model & Provider</Heading>
                    <Text type="supporting" color="secondary">
                      Select the primary and optional fallback LLMs powering
                      Socratic tutoring, flashcard extraction, and
                      Knowledgebase synthesis.
                    </Text>
                  </VStack>

                  <FormLayout direction="vertical">
                    <Selector
                      label="Active provider"
                      options={providerOptions}
                      value={llmProvider}
                      onChange={handleProviderChange}
                      width="100%"
                    />

                    <TextInput
                      label="Model ID"
                      description="Examples: us.anthropic.claude-sonnet-4-6, gemini-2.5-pro, claude-sonnet-4-5, gpt-4.1, or llama3.2 (Ollama)."
                      value={llmModel}
                      onChange={setLlmModel}
                      width="100%"
                    />

                    {isCloud ? (
                      <Selector
                        label="OpenAI-compatible HTTPS Endpoint"
                        description="Restricted to operator-allowlisted HTTPS endpoints in cloud mode."
                        options={allowedOpenaiUrls.map((url) => ({
                          value: url,
                          label: url,
                        }))}
                        value={effectiveOpenaiBaseUrl}
                        onChange={setOpenaiBaseUrl}
                        width="100%"
                      />
                    ) : (
                      <TextInput
                        label="OpenAI-compatible Base URL"
                        type="url"
                        description="Used when OpenAI / Local Ollama is active. Localhost Ollama requires no API key."
                        value={openaiBaseUrl}
                        onChange={setOpenaiBaseUrl}
                        width="100%"
                      />
                    )}

                    <Selector
                      label="Fallback provider"
                      description="Automatic failover target before the first streamed token if the primary provider throttles or fails."
                      options={fallbackOptions}
                      value={fallbackProvider}
                      onChange={handleFallbackProviderChange}
                      width="100%"
                    />

                    {fallbackProvider !== "none" ? (
                      <TextInput
                        label="Fallback model ID"
                        description="Model ID invoked on the fallback provider."
                        value={fallbackModel}
                        onChange={setFallbackModel}
                        width="100%"
                      />
                    ) : null}

                    <HStack gap={3} vAlign="center">
                      <Button
                        label="Test connection"
                        variant="secondary"
                        isLoading={isTesting}
                        onClick={() => void handleTestConnection()}
                      />
                      <Text type="supporting" color="secondary">
                        Sends a minimal verification request using current form
                        values.
                      </Text>
                    </HStack>

                    {testResult ? (
                      <Banner
                        status={testResult.ok ? "success" : "error"}
                        collapsible={false}
                        title={
                          testResult.ok
                            ? `Success: Connected in ${testResult.latencyMs}ms`
                            : "Connection failed"
                        }
                        description={testResult.message}
                      />
                    ) : null}
                  </FormLayout>
                </Grid>

                <Divider />

                <Grid columns={{ minWidth: 280 }} gap={8}>
                  <VStack gap={1}>
                    <Heading level={2}>Provider Credentials</Heading>
                    <Text type="supporting" color="secondary">
                      {isCloud
                        ? "Cloud credentials are provisioned via AWS IAM roles and SSM Parameter Store. Raw secrets never enter the database or browser."
                        : "Stored keys override environment variables from .env. Raw secrets are never sent back to the browser."}
                    </Text>
                  </VStack>

                  {isCloud ? (
                    <VStack gap={4}>
                      <Banner
                        status="info"
                        collapsible={false}
                        title="Info: Managed in AWS IAM & SSM Parameter Store"
                        description="Browser and database API key writes are disabled in cloud mode. Configure external provider keys as SSM Standard SecureString parameters."
                      />
                      <List
                        density="balanced"
                        hasDividers
                        header="Configured cloud providers"
                      >
                        {cloudCredentialRows.map((row) => {
                          const configured = row.status?.configured === true;
                          const statusText = configured
                            ? row.status?.source === "iam"
                              ? "IAM Role ready"
                              : "SSM SecureString"
                            : "Not configured";
                          return (
                            <ListItem
                              key={row.id}
                              itemKey={row.id}
                              label={row.label}
                              description={row.description}
                              startContent={
                                <StatusDot
                                  variant={configured ? "success" : "neutral"}
                                  label={`${row.label}: ${statusText}`}
                                />
                              }
                              endContent={
                                <Text type="supporting" color="secondary">
                                  {statusText}
                                </Text>
                              }
                            />
                          );
                        })}
                      </List>
                    </VStack>
                  ) : (
                    <FormLayout direction="vertical">
                      {localKeyFields.map((entry) => (
                        <VStack key={entry.field} gap={2}>
                          <TextInput
                            label={entry.label}
                            type="password"
                            placeholder={entry.placeholder}
                            value={entry.value}
                            onChange={entry.onChange}
                            status={keyStatusBanner(
                              entry.status,
                              entry.clearLabel
                            )}
                            statusVariant="detached"
                            width="100%"
                          />
                          {entry.status?.source === "db" ? (
                            <HStack>
                              <Button
                                label={`Clear stored ${entry.clearLabel} key`}
                                variant="ghost"
                                size="sm"
                                onClick={() =>
                                  void handleClearKey(
                                    entry.field,
                                    entry.clearLabel
                                  )
                                }
                              />
                            </HStack>
                          ) : null}
                        </VStack>
                      ))}
                    </FormLayout>
                  )}
                </Grid>
              </VStack>
            ) : null}

            {activeSection === "retention" ? (
              <Grid columns={{ minWidth: 280 }} gap={8}>
                <VStack gap={1}>
                  <Heading level={2}>Subskill Cohort Graduation</Heading>
                  <Text type="supporting" color="secondary">
                    A subskill graduates into the Topic Knowledgebase when 100%
                    of its active flashcards satisfy this retention policy.
                  </Text>
                </VStack>

                <Section padding={5}>
                  <VStack gap={4}>
                    <Heading level={3}>Retention Threshold Preset</Heading>
                    <SegmentedControl
                      label="Retention threshold preset"
                      value={retentionPreset}
                      onChange={(val) =>
                        setRetentionPreset(val as RetentionPreset)
                      }
                    >
                      <SegmentedControlItem value="standard" label="Standard" />
                      <SegmentedControlItem value="strict" label="Strict" />
                      <SegmentedControlItem value="rapid" label="Rapid" />
                    </SegmentedControl>

                    {retentionPreset === "standard" ? (
                      <Text type="supporting" color="secondary">
                        Standard (Default): Every active card in the subskill
                        must reach FSRS review state with stability &gt;= 3.0
                        days and at least 2 consecutive Good/Easy reviews.
                      </Text>
                    ) : null}
                    {retentionPreset === "strict" ? (
                      <Text type="supporting" color="secondary">
                        Strict: Every active card in the subskill must reach
                        FSRS review state with stability &gt;= 7.0 days and at
                        least 3 consecutive Good/Easy reviews.
                      </Text>
                    ) : null}
                    {retentionPreset === "rapid" ? (
                      <Text type="supporting" color="secondary">
                        Rapid: Every active card in the subskill needs at least
                        1 Good/Easy review, enabling same-session graduation and
                        fast workflow verification.
                      </Text>
                    ) : null}

                    <Divider />

                    <Switch
                      label="Auto-approve session flashcards"
                      description="Commit AI-extracted flashcards directly to your Due queue on session close instead of pausing on the curation drawer."
                      value={autoCommitCards}
                      onChange={setAutoCommitCards}
                    />
                  </VStack>
                </Section>
              </Grid>
            ) : null}

            {activeSection === "appearance" ? (
              <Grid columns={{ minWidth: 280 }} gap={8}>
                <VStack gap={1}>
                  <Heading level={2}>Theme & Color Mode</Heading>
                  <Text type="supporting" color="secondary">
                    Astryx design tokens adapt automatically across light, dark,
                    and system color modes.
                  </Text>
                </VStack>

                <VStack gap={5}>
                  <VStack gap={2}>
                    <Heading level={3}>Color Mode</Heading>
                    <SegmentedControl
                      label="Color mode"
                      value={colorMode}
                      onChange={(val) => setColorMode(val as ColorMode)}
                    >
                      <SegmentedControlItem value="system" label="System" />
                      <SegmentedControlItem value="light" label="Light" />
                      <SegmentedControlItem value="dark" label="Dark" />
                    </SegmentedControl>
                  </VStack>

                  <Selector
                    label="Astryx theme"
                    options={themeOptions}
                    value={themeSlug}
                    onChange={setThemeSlug}
                    width="100%"
                  />
                </VStack>
              </Grid>
            ) : null}
          </VStack>
        </LayoutContent>
      }
    />
  );
}
