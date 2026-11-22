import { useEffect, useMemo, useRef, useState } from "react";
import { useSearchParams } from "react-router-dom";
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
import {
  Selector,
  type SelectorOptionData,
  type SelectorOptionType,
} from "@astryxdesign/core/Selector";
import { StatusDot } from "@astryxdesign/core/StatusDot";
import { Switch } from "@astryxdesign/core/Switch";
import { Tab, TabList } from "@astryxdesign/core/TabList";
import { Text } from "@astryxdesign/core/Text";
import { TextInput } from "@astryxdesign/core/TextInput";
import { useToast } from "@astryxdesign/core/Toast";
import {
  AstryxThemeSlugSchema,
  DEFAULT_MODELS_BY_PROVIDER,
  DEFAULT_OPENAI_BASE_URL,
  type AstryxThemeSlug,
  type ColorMode,
  type LLMProviderId,
  type ModelOptionDto,
  type ProviderKeyStatus,
  type ProviderModelsResponse,
  type RetentionPreset,
  type TestLLMResult,
} from "../../shared/contracts.js";
import {
  listProviderModels,
  testLLMConnection,
  updateSettings,
} from "../api/client.js";
import {
  ModelSetupGuideDrawer,
  type GuideTabId,
} from "../components/ModelSetupGuideDrawer.js";
import { useWorkspace } from "../state/WorkspaceContext.js";
import {
  buildThemeSelectorOptions,
  isDarkOnlyTheme,
} from "../themeCatalog.js";

type SettingsSection = "ai" | "retention" | "appearance";

const CUSTOM_MODEL_SENTINEL = "__custom__";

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
        "US cross-region inference profiles via AWS IAM (Converse + prompt cache)",
    },
    {
      value: "openrouter",
      label: "OpenRouter (Multi-Provider Catalog)",
      description:
        "300+ models across Claude, Gemini, GPT, and DeepSeek via https://openrouter.ai/api/v1",
    },
    {
      value: "gemini",
      label: "Google Gemini (@google/genai)",
      description: "Direct Google AI models via Gemini API",
    },
    {
      value: "anthropic",
      label: "Anthropic Claude",
      description: "Direct Claude models via @anthropic-ai/sdk",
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

function providerToGuideTab(provider: LLMProviderId): GuideTabId {
  if (provider === "bedrock") return "bedrock";
  if (provider === "openrouter") return "openrouter";
  return "external";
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

function buildModelSelectorOptions(
  models: ModelOptionDto[],
  currentValue: string,
  source: "live" | "curated" | undefined,
  isLoading: boolean
): SelectorOptionType[] {
  const options: SelectorOptionType[] = [];
  const trimmedCurrent = currentValue.trim();

  if (trimmedCurrent && !models.some((m) => m.id === trimmedCurrent)) {
    options.push({
      type: "section",
      title: "Current Selection",
      options: [
        {
          value: trimmedCurrent,
          label: trimmedCurrent,
          description: isLoading
            ? "Loading provider catalog..."
            : "Saved or custom model ID",
        },
      ],
    });
  }

  const toOption = (m: ModelOptionDto): SelectorOptionData => ({
    value: m.id,
    label: m.label,
    description: m.description,
  });

  const recommended = models.filter((m) => m.recommended);
  const others = models.filter((m) => !m.recommended);

  if (recommended.length > 0) {
    options.push({
      type: "section",
      title: "Recommended for Skilling",
      options: recommended.map(toOption),
    });
  }

  if (others.length > 0) {
    options.push({
      type: "section",
      title: source === "live" ? "All Available Models" : "Available Models",
      options: others.map(toOption),
    });
  }

  options.push({ type: "divider" });
  options.push({
    value: CUSTOM_MODEL_SENTINEL,
    label: "Custom model ID...",
    description: "Type any model slug or Bedrock inference profile ARN manually",
  });

  return options;
}

interface ModelPickerFieldProps {
  label: string;
  description: string;
  provider: LLMProviderId;
  value: string;
  onChange: (next: string) => void;
  catalog: ProviderModelsResponse | null;
  isLoading: boolean;
  onRefresh: () => void;
  customActive: boolean;
  onCustomActiveChange: (active: boolean) => void;
}

function ModelPickerField({
  label,
  description,
  provider,
  value,
  onChange,
  catalog,
  isLoading,
  onRefresh,
  customActive,
  onCustomActiveChange,
}: ModelPickerFieldProps) {
  const selectorOptions = useMemo(
    () =>
      buildModelSelectorOptions(
        catalog?.models ?? [],
        value,
        catalog?.source,
        isLoading
      ),
    [catalog, value, isLoading]
  );

  const statusText = useMemo(() => {
    if (isLoading && !catalog) return "Loading provider models...";
    if (catalog?.warning) return catalog.warning;
    if (catalog?.source === "live") {
      return `Live catalog (${catalog.models.length} models)`;
    }
    if (catalog) {
      return `Curated (${catalog.models.length} models)`;
    }
    return "";
  }, [catalog, isLoading]);

  if (customActive) {
    return (
      <VStack gap={2}>
        <TextInput
          label={label}
          description="Enter any model ID, OpenRouter slug, or Bedrock inference profile ARN."
          placeholder={DEFAULT_MODELS_BY_PROVIDER[provider]}
          value={value}
          onChange={onChange}
          width="100%"
        />
        <HStack gap={2} vAlign="center">
          <Button
            label="Choose from model dropdown"
            variant="ghost"
            size="sm"
            onClick={() => onCustomActiveChange(false)}
          />
        </HStack>
      </VStack>
    );
  }

  return (
    <VStack gap={2}>
      <Selector
        label={label}
        description={description}
        options={selectorOptions}
        value={value || undefined}
        onChange={(next) => {
          if (next === CUSTOM_MODEL_SENTINEL) {
            onCustomActiveChange(true);
            return;
          }
          onCustomActiveChange(false);
          onChange(next);
        }}
        hasSearch
        searchPlaceholder="Filter models by name..."
        isLoading={isLoading}
        emptySearchText="No matching models found. Choose Custom model ID... below if needed."
        width="100%"
      />
      <HStack gap={2} vAlign="center" wrap="wrap">
        <Button
          label={isLoading ? "Refreshing..." : "Refresh models"}
          variant="ghost"
          size="sm"
          isDisabled={isLoading}
          onClick={onRefresh}
        />
        {statusText ? (
          <Text type="supporting" color="secondary">
            {statusText}
          </Text>
        ) : null}
      </HStack>
    </VStack>
  );
}

export function SettingsPage() {
  const isNarrow = useMediaQuery("(max-width: 768px)");
  const [searchParams, setSearchParams] = useSearchParams();
  const { settings, applySettings, setAppearance } = useWorkspace();
  const toast = useToast();

  const isCloud = settings?.cloudMode === true;

  const sectionParam = searchParams.get("section");
  const [activeSection, setActiveSection] = useState<SettingsSection>(
    sectionParam === "ai" ||
      sectionParam === "retention" ||
      sectionParam === "appearance"
      ? sectionParam
      : "ai"
  );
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
  const [themeSlug, setThemeSlug] = useState<AstryxThemeSlug>("neutral");
  const [colorMode, setColorMode] = useState<ColorMode>("system");

  useEffect(() => {
    if (
      sectionParam === "ai" ||
      sectionParam === "retention" ||
      sectionParam === "appearance"
    ) {
      setActiveSection(sectionParam);
    }
  }, [sectionParam]);

  function selectSection(next: SettingsSection) {
    setActiveSection(next);
    if (searchParams.has("section")) {
      setSearchParams({ section: next }, { replace: true });
    }
  }

  const [openrouterKeyInput, setOpenrouterKeyInput] = useState("");
  const [geminiKeyInput, setGeminiKeyInput] = useState("");
  const [anthropicKeyInput, setAnthropicKeyInput] = useState("");
  const [openaiKeyInput, setOpenaiKeyInput] = useState("");

  const [isCustomPrimaryModel, setIsCustomPrimaryModel] = useState(false);
  const [isCustomFallbackModel, setIsCustomFallbackModel] = useState(false);

  const [primaryCatalog, setPrimaryCatalog] =
    useState<ProviderModelsResponse | null>(null);
  const [primaryCatalogLoading, setPrimaryCatalogLoading] = useState(false);
  const [primaryCatalogNonce, setPrimaryCatalogNonce] = useState(0);
  const primaryForceRefreshRef = useRef(false);

  const [fallbackCatalog, setFallbackCatalog] =
    useState<ProviderModelsResponse | null>(null);
  const [fallbackCatalogLoading, setFallbackCatalogLoading] = useState(false);
  const [fallbackCatalogNonce, setFallbackCatalogNonce] = useState(0);
  const fallbackForceRefreshRef = useRef(false);

  const [isGuideOpen, setIsGuideOpen] = useState(false);
  const [guideTab, setGuideTab] = useState<GuideTabId>("overview");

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

  const primaryCatalogBaseUrl =
    llmProvider === "openai_compatible" ? effectiveOpenaiBaseUrl : undefined;
  const fallbackCatalogBaseUrl =
    fallbackProvider === "openai_compatible" ? effectiveOpenaiBaseUrl : undefined;

  useEffect(() => {
    if (!settings) return;
    let cancelled = false;
    const forceRefresh = primaryForceRefreshRef.current;
    primaryForceRefreshRef.current = false;
    setPrimaryCatalogLoading(true);

    listProviderModels({
      provider: llmProvider,
      baseUrl: primaryCatalogBaseUrl,
      refresh: forceRefresh,
    })
      .then((res) => {
        if (!cancelled) {
          setPrimaryCatalog(res);
        }
      })
      .catch((err) => {
        if (!cancelled) {
          setPrimaryCatalog({
            provider: llmProvider,
            source: "curated",
            models: [
              {
                id: DEFAULT_MODELS_BY_PROVIDER[llmProvider],
                label: DEFAULT_MODELS_BY_PROVIDER[llmProvider],
                recommended: true,
              },
            ],
            warning:
              err instanceof Error
                ? `Could not load model catalog (${err.message}).`
                : "Could not load model catalog.",
          });
        }
      })
      .finally(() => {
        if (!cancelled) {
          setPrimaryCatalogLoading(false);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [settings, llmProvider, primaryCatalogBaseUrl, primaryCatalogNonce]);

  useEffect(() => {
    if (!settings || fallbackProvider === "none") {
      setFallbackCatalog(null);
      setFallbackCatalogLoading(false);
      return;
    }
    let cancelled = false;
    const forceRefresh = fallbackForceRefreshRef.current;
    fallbackForceRefreshRef.current = false;
    setFallbackCatalogLoading(true);

    listProviderModels({
      provider: fallbackProvider,
      baseUrl: fallbackCatalogBaseUrl,
      refresh: forceRefresh,
    })
      .then((res) => {
        if (!cancelled) {
          setFallbackCatalog(res);
        }
      })
      .catch((err) => {
        if (!cancelled) {
          setFallbackCatalog({
            provider: fallbackProvider,
            source: "curated",
            models: [
              {
                id: DEFAULT_MODELS_BY_PROVIDER[fallbackProvider],
                label: DEFAULT_MODELS_BY_PROVIDER[fallbackProvider],
                recommended: true,
              },
            ],
            warning:
              err instanceof Error
                ? `Could not load fallback catalog (${err.message}).`
                : "Could not load fallback catalog.",
          });
        }
      })
      .finally(() => {
        if (!cancelled) {
          setFallbackCatalogLoading(false);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [settings, fallbackProvider, fallbackCatalogBaseUrl, fallbackCatalogNonce]);

  function openGuide(tab: GuideTabId) {
    setGuideTab(tab);
    setIsGuideOpen(true);
  }

  function handleProviderChange(nextValue: string) {
    const nextProvider = nextValue as LLMProviderId;
    setLlmProvider(nextProvider);
    setIsCustomPrimaryModel(false);
    if (nextProvider === settings?.llmProvider) {
      setLlmModel(settings.llmModel);
    } else {
      setLlmModel(DEFAULT_MODELS_BY_PROVIDER[nextProvider]);
    }
    setTestResult(null);
  }

  function handleFallbackProviderChange(nextValue: string) {
    if (nextValue === "none") {
      setFallbackProvider("none");
      setFallbackModel("");
      setIsCustomFallbackModel(false);
      return;
    }
    const nextProvider = nextValue as LLMProviderId;
    setFallbackProvider(nextProvider);
    setIsCustomFallbackModel(false);
    if (
      nextProvider === settings?.fallbackProvider &&
      settings.fallbackModel?.trim()
    ) {
      setFallbackModel(settings.fallbackModel);
    } else {
      setFallbackModel(DEFAULT_MODELS_BY_PROVIDER[nextProvider]);
    }
  }

  async function handleSave() {
    setIsSaving(true);
    try {
      const apiKeys: {
        openrouter?: string | null;
        gemini?: string | null;
        anthropic?: string | null;
        openaiCompatible?: string | null;
      } = {};
      if (!isCloud) {
        if (openrouterKeyInput.trim())
          apiKeys.openrouter = openrouterKeyInput.trim();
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
      setOpenrouterKeyInput("");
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
    providerField: "openrouter" | "gemini" | "anthropic" | "openaiCompatible",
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
          : llmProvider === "openrouter"
            ? openrouterKeyInput.trim()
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

  const showOpenAIBaseUrlField =
    llmProvider === "openai_compatible" ||
    fallbackProvider === "openai_compatible";

  const themeOptions = useMemo(() => buildThemeSelectorOptions(), []);

  function handleThemeChange(nextValue: string) {
    const parsed = AstryxThemeSlugSchema.safeParse(nextValue);
    if (!parsed.success) return;
    const nextSlug = parsed.data;
    setThemeSlug(nextSlug);
    setAppearance({ themeSlug: nextSlug });
    void updateSettings({ themeSlug: nextSlug }).catch((err) => {
      toast({
        type: "error",
        body: err instanceof Error ? err.message : "Failed to save theme",
        uniqueID: "settings-theme-save-error",
      });
    });
  }

  function handleColorModeChange(nextValue: string) {
    const nextMode = nextValue as ColorMode;
    setColorMode(nextMode);
    setAppearance({ colorMode: nextMode });
    void updateSettings({ colorMode: nextMode }).catch((err) => {
      toast({
        type: "error",
        body: err instanceof Error ? err.message : "Failed to save color mode",
        uniqueID: "settings-colormode-save-error",
      });
    });
  }

  const cloudCredentialRows: Array<{
    id: string;
    label: string;
    description: string;
    status: ProviderKeyStatus | undefined;
    guideTab: GuideTabId;
  }> = [
    {
      id: "bedrock",
      label: "Amazon Bedrock",
      description: "Authenticated via Lambda IAM execution role",
      status: settings?.keys.bedrock,
      guideTab: "bedrock",
    },
    {
      id: "openrouter",
      label: "OpenRouter",
      description: "SSM: /skilling/prod/providers/openrouter/api-key",
      status: settings?.keys.openrouter,
      guideTab: "openrouter",
    },
    {
      id: "gemini",
      label: "Google Gemini",
      description: "SSM: /skilling/prod/providers/gemini/api-key",
      status: settings?.keys.gemini,
      guideTab: "external",
    },
    {
      id: "anthropic",
      label: "Anthropic Claude",
      description: "SSM: /skilling/prod/providers/anthropic/api-key",
      status: settings?.keys.anthropic,
      guideTab: "external",
    },
    {
      id: "openaiCompatible",
      label: "OpenAI-Compatible",
      description: "SSM: /skilling/prod/providers/openai/api-key",
      status: settings?.keys.openaiCompatible,
      guideTab: "external",
    },
  ];

  const localKeyFields: Array<{
    field: "openrouter" | "gemini" | "anthropic" | "openaiCompatible";
    label: string;
    placeholder: string;
    value: string;
    onChange: (next: string) => void;
    status: ProviderKeyStatus | undefined;
    clearLabel: string;
    guideTab: GuideTabId;
  }> = [
    {
      field: "openrouter",
      label: "OpenRouter API Key",
      placeholder: "Enter new OpenRouter API key (sk-or-v1-...)",
      value: openrouterKeyInput,
      onChange: setOpenrouterKeyInput,
      status: settings?.keys.openrouter,
      clearLabel: "OpenRouter",
      guideTab: "openrouter",
    },
    {
      field: "gemini",
      label: "Gemini API Key",
      placeholder: "Enter new Gemini API key to save",
      value: geminiKeyInput,
      onChange: setGeminiKeyInput,
      status: settings?.keys.gemini,
      clearLabel: "Gemini",
      guideTab: "external",
    },
    {
      field: "anthropic",
      label: "Anthropic API Key",
      placeholder: "Enter new Anthropic API key to save",
      value: anthropicKeyInput,
      onChange: setAnthropicKeyInput,
      status: settings?.keys.anthropic,
      clearLabel: "Anthropic",
      guideTab: "external",
    },
    {
      field: "openaiCompatible",
      label: "OpenAI-Compatible API Key",
      placeholder: "Enter API key (optional for localhost Ollama)",
      value: openaiKeyInput,
      onChange: setOpenaiKeyInput,
      status: settings?.keys.openaiCompatible,
      clearLabel: "OpenAI-compatible",
      guideTab: "external",
    },
  ];

  return (
    <>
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
                    onClick={() => selectSection(sec.id)}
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
                  onChange={(val) => selectSection(val as SettingsSection)}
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
                    <VStack gap={3}>
                      <VStack gap={1}>
                        <Heading level={2}>Model & Provider</Heading>
                        <Text type="supporting" color="secondary">
                          Select the primary and optional fallback LLMs powering
                          Socratic tutoring, flashcard extraction, and
                          Knowledgebase synthesis.
                        </Text>
                      </VStack>
                      <HStack>
                        <Button
                          label="Model & Setup Guide"
                          variant="secondary"
                          size="sm"
                          onClick={() =>
                            openGuide(providerToGuideTab(llmProvider))
                          }
                        />
                      </HStack>
                    </VStack>

                    <FormLayout direction="vertical">
                      <Selector
                        label="Active provider"
                        options={providerOptions}
                        value={llmProvider}
                        onChange={handleProviderChange}
                        width="100%"
                      />

                      <ModelPickerField
                        label="Model"
                        description="Search live models for this provider or choose Custom model ID..."
                        provider={llmProvider}
                        value={llmModel}
                        onChange={setLlmModel}
                        catalog={primaryCatalog}
                        isLoading={primaryCatalogLoading}
                        onRefresh={() => {
                          primaryForceRefreshRef.current = true;
                          setPrimaryCatalogNonce((n) => n + 1);
                        }}
                        customActive={isCustomPrimaryModel}
                        onCustomActiveChange={setIsCustomPrimaryModel}
                      />

                      {showOpenAIBaseUrlField ? (
                        isCloud ? (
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
                        )
                      ) : null}

                      <Selector
                        label="Fallback provider"
                        description="Automatic failover target before the first streamed token if the primary provider throttles or fails."
                        options={fallbackOptions}
                        value={fallbackProvider}
                        onChange={handleFallbackProviderChange}
                        width="100%"
                      />

                      {fallbackProvider !== "none" ? (
                        <ModelPickerField
                          label="Fallback model"
                          description="Model invoked when failing over to the fallback provider."
                          provider={fallbackProvider}
                          value={fallbackModel}
                          onChange={setFallbackModel}
                          catalog={fallbackCatalog}
                          isLoading={fallbackCatalogLoading}
                          onRefresh={() => {
                            fallbackForceRefreshRef.current = true;
                            setFallbackCatalogNonce((n) => n + 1);
                          }}
                          customActive={isCustomFallbackModel}
                          onCustomActiveChange={setIsCustomFallbackModel}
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
                          Sends a minimal verification request using current
                          form values.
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
                    <VStack gap={3}>
                      <VStack gap={1}>
                        <Heading level={2}>Provider Credentials</Heading>
                        <Text type="supporting" color="secondary">
                          {isCloud
                            ? "Cloud credentials are provisioned via AWS IAM roles and SSM Parameter Store. Raw secrets never enter the database or browser."
                            : "Stored keys override environment variables from .env. Raw secrets are never sent back to the browser."}
                        </Text>
                      </VStack>
                      <HStack>
                        <Button
                          label="Credential Setup Guide"
                          variant="ghost"
                          size="sm"
                          onClick={() =>
                            openGuide(providerToGuideTab(llmProvider))
                          }
                        />
                      </HStack>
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
                                  <HStack gap={2} vAlign="center">
                                    <Text type="supporting" color="secondary">
                                      {statusText}
                                    </Text>
                                    <Button
                                      label="Setup"
                                      variant="ghost"
                                      size="sm"
                                      onClick={() => openGuide(row.guideTab)}
                                    />
                                  </HStack>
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
                            <HStack gap={2} vAlign="center">
                              {entry.status?.source === "db" ? (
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
                              ) : null}
                              <Button
                                label="Setup guide"
                                variant="ghost"
                                size="sm"
                                onClick={() => openGuide(entry.guideTab)}
                              />
                            </HStack>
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
                      A subskill cohort becomes ready for structured Knowledgebase
                      page generation when 100% of its active flashcards satisfy
                      this retention policy.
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
                        <SegmentedControlItem
                          value="standard"
                          label="Standard"
                        />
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
                          Rapid: Every active card in the subskill needs at
                          least 1 Good/Easy review, enabling same-session
                          graduation and fast workflow verification.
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
                      Astryx design tokens adapt automatically across light,
                      dark, and system color modes.
                    </Text>
                  </VStack>

                  <VStack gap={5}>
                    <VStack gap={2}>
                      <Heading level={3}>Color Mode</Heading>
                      <SegmentedControl
                        label="Color mode"
                        value={colorMode}
                        onChange={handleColorModeChange}
                      >
                        <SegmentedControlItem value="system" label="System" />
                        <SegmentedControlItem value="light" label="Light" />
                        <SegmentedControlItem value="dark" label="Dark" />
                      </SegmentedControl>
                      {isDarkOnlyTheme(themeSlug) ? (
                        <Text type="supporting" color="secondary">
                          Gothic uses a dark-only palette. Your preferred color
                          mode is saved and applies when switching to other
                          themes.
                        </Text>
                      ) : null}
                    </VStack>

                    <Selector
                      label="Astryx theme"
                      description="Choose from the official Astryx theme collection. Changes apply immediately."
                      options={themeOptions}
                      value={themeSlug}
                      onChange={handleThemeChange}
                      width="100%"
                    />
                  </VStack>
                </Grid>
              ) : null}
            </VStack>
          </LayoutContent>
        }
      />

      <ModelSetupGuideDrawer
        isOpen={isGuideOpen}
        onOpenChange={setIsGuideOpen}
        initialTab={guideTab}
        isCloud={isCloud}
      />
    </>
  );
}
