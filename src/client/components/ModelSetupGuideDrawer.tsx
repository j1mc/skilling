import { useEffect, useState } from "react";
import { Banner } from "@astryxdesign/core/Banner";
import { Button } from "@astryxdesign/core/Button";
import { Code } from "@astryxdesign/core/Code";
import { CodeBlock } from "@astryxdesign/core/CodeBlock";
import { Divider } from "@astryxdesign/core/Divider";
import { Drawer, DrawerHeader } from "@astryxdesign/core/Drawer";
import { Heading } from "@astryxdesign/core/Heading";
import {
  Card,
  HStack,
  Layout,
  LayoutContent,
  LayoutFooter,
  VStack,
} from "@astryxdesign/core/Layout";
import { List, ListItem } from "@astryxdesign/core/List";
import { Tab, TabList } from "@astryxdesign/core/TabList";
import { Text } from "@astryxdesign/core/Text";

export type GuideTabId = "overview" | "bedrock" | "openrouter" | "external";

export interface ModelSetupGuideDrawerProps {
  isOpen: boolean;
  onOpenChange: (isOpen: boolean) => void;
  initialTab?: GuideTabId;
  isCloud: boolean;
}

const BEDROCK_IAM_SNIPPET = `// infra/lib/appStack.ts
const bedrockFoundationResources = [
  "arn:aws:bedrock:*::foundation-model/amazon.ergo-*",
  "arn:aws:bedrock:*::foundation-model/anthropic.claude-sonnet-*",
  "arn:aws:bedrock:*::foundation-model/anthropic.claude-haiku-*",
  "arn:aws:bedrock:*::foundation-model/amazon.nova-*",
  "arn:aws:bedrock:*::foundation-model/deepseek.*",
  "arn:aws:bedrock:*::foundation-model/mistral.*",
  "arn:aws:bedrock:*::foundation-model/google.gemma-*",
];`;

const OPENROUTER_SSM_SNIPPET = `aws ssm put-parameter \\
  --region us-east-1 \\
  --name /skilling/prod/providers/openrouter/api-key \\
  --type SecureString \\
  --value "sk-or-v1-your-key-here" \\
  --overwrite`;

const OPENROUTER_LOCAL_ENV = `LLM_PROVIDER=openrouter
LLM_MODEL=anthropic/claude-sonnet-4.6
OPENROUTER_API_KEY=sk-or-v1-your-key-here`;

const EXTERNAL_SSM_SNIPPET = `# Google Gemini
aws ssm put-parameter --region us-east-1 \\
  --name /skilling/prod/providers/gemini/api-key \\
  --type SecureString --value "AIza..." --overwrite

# Anthropic Direct
aws ssm put-parameter --region us-east-1 \\
  --name /skilling/prod/providers/anthropic/api-key \\
  --type SecureString --value "sk-ant-..." --overwrite

# OpenAI-compatible (OpenAI, Groq, DeepSeek, Together, Fireworks)
aws ssm put-parameter --region us-east-1 \\
  --name /skilling/prod/providers/openai/api-key \\
  --type SecureString --value "sk-..." --overwrite`;

const OLLAMA_SNIPPET = `# 1. Start Ollama locally and pull a chat model
ollama pull llama3.2

# 2. In Settings, pick "OpenAI / Local Ollama"
#    Base URL: http://localhost:11434/v1 (no API key needed)
#    Click "Refresh models" to load your local Ollama models`;

const BEDROCK_LOCAL_ENV = `AWS_REGION=us-east-1
AWS_PROFILE=your-aws-profile
LLM_PROVIDER=bedrock
LLM_MODEL=us.amazon.ergo-1.0`;

export function ModelSetupGuideDrawer({
  isOpen,
  onOpenChange,
  initialTab = "overview",
  isCloud,
}: ModelSetupGuideDrawerProps) {
  const [activeTab, setActiveTab] = useState<GuideTabId>(initialTab);

  useEffect(() => {
    if (isOpen) {
      setActiveTab(initialTab);
    }
  }, [isOpen, initialTab]);

  return (
    <Drawer
      isOpen={isOpen}
      onOpenChange={onOpenChange}
      label="Model & Provider Setup Guide"
      width={620}
    >
      <Layout
        header={
          <DrawerHeader
            title="Model & Provider Setup Guide"
            subtitle="Selecting models, configuring credentials, and managing failover"
            onOpenChange={onOpenChange}
            hasDivider
          />
        }
        content={
          <LayoutContent padding={4}>
            <VStack gap={4}>
              <TabList
                value={activeTab}
                onChange={(val) => setActiveTab(val as GuideTabId)}
                hasDivider
              >
                <Tab value="overview" label="Overview" />
                <Tab value="bedrock" label="Bedrock" />
                <Tab value="openrouter" label="OpenRouter" />
                <Tab value="external" label="Gemini, Claude & OpenAI" />
              </TabList>

              {activeTab === "overview" ? (
                <VStack gap={4}>
                  <Banner
                    status="info"
                    collapsible={false}
                    title={
                      isCloud
                        ? "AWS Cloud Mode Active"
                        : "Local Development Mode"
                    }
                    description={
                      isCloud
                        ? "API keys are managed in AWS SSM Parameter Store (/skilling/prod/providers/*) and Bedrock uses Lambda IAM. Browser API key writes are disabled."
                        : "Credentials can be saved in the local SQLite database or loaded from .env environment variables."
                    }
                  />

                  <VStack gap={2}>
                    <Heading level={3}>How Model Selection Works</Heading>
                    <Text color="secondary">
                      When you choose a provider, Skilling fetches the
                      provider&apos;s live model catalog server-side (cached for
                      10 minutes) and groups options into{" "}
                      <Code size="inherit">Recommended for Skilling</Code> and{" "}
                      <Code size="inherit">All Available Models</Code>.
                    </Text>
                    <List density="balanced" hasDividers>
                      <ListItem
                        itemKey="refresh"
                        label="Live catalog & Refresh models"
                        description="Queries AWS Bedrock inference profiles, OpenRouter's public catalog, or your configured provider API directly—your keys never touch the browser."
                      />
                      <ListItem
                        itemKey="custom"
                        label="Custom model ID escape hatch"
                        description='Select "Custom model ID..." at the bottom of the dropdown whenever you want to type a preview slug or Bedrock profile ARN manually.'
                      />
                      <ListItem
                        itemKey="test"
                        label="Verify before saving"
                        description='Click "Test connection" to send a lightweight 8-token ping with the currently selected provider and model before saving.'
                      />
                    </List>
                  </VStack>

                  <Divider />

                  <VStack gap={2}>
                    <Heading level={3}>Automatic Failover & Task Routing</Heading>
                    <Text color="secondary">
                      Setting a <Code size="inherit">Fallback provider</Code>{" "}
                      enables automatic failover before the first streamed token
                      if the primary provider throttles, times out (12s TTFB),
                      or trips the 3-failure circuit breaker (60s cooldown). On
                      Bedrock, flashcard extraction defaults to{" "}
                      <Code size="inherit">us.amazon.ergo-1.0</Code>{" "}
                      unless overridden by the Extraction model
                      setting or{" "}
                      <Code size="inherit">LLM_MODEL_EXTRACTION</Code>.
                    </Text>
                  </VStack>
                </VStack>
              ) : null}

              {activeTab === "bedrock" ? (
                <VStack gap={4}>
                  <VStack gap={2}>
                    <Heading level={3}>
                      Amazon Bedrock Inference Profiles
                    </Heading>
                    <Text color="secondary">
                      Skilling discovers <Code size="inherit">ACTIVE</Code> US
                      Cross-Region Inference Profiles via{" "}
                      <Code size="inherit">bedrock:ListInferenceProfiles</Code>{" "}
                      and filters the dropdown to families authorized by your
                      Lambda IAM policy so you never pick an unpermitted model:
                    </Text>
                    <List density="balanced" hasDividers>
                      <ListItem
                        itemKey="ergo"
                        label="Amazon Ergo 1.0"
                        description="Default Socratic dialogue, KB synthesis, and flashcard extraction model with 5-minute prompt caching."
                      />
                      <ListItem
                        itemKey="sonnet"
                        label="Anthropic Claude Sonnet (4.5 / 4.6+)"
                        description="Socratic dialogue & synthesis models with 1-hour prompt caching."
                      />
                      <ListItem
                        itemKey="haiku"
                        label="Anthropic Claude Haiku (4.5+)"
                        description="Low-latency conversational turns and extraction."
                      />
                      <ListItem
                        itemKey="nova"
                        label="Amazon Nova (Pro, Lite, Micro, Premier)"
                        description="Economical general & extraction models with 5-minute prompt caching."
                      />
                      <ListItem
                        itemKey="other-families"
                        label="DeepSeek, Mistral & Google Gemma"
                        description="US regional text/reasoning profiles matching deepseek.*, mistral.*, or google.gemma-*."
                      />
                    </List>
                  </VStack>

                  <Card padding={4}>
                    <VStack gap={2}>
                      <Heading level={4}>
                        Cost-Tagged Application Profiles
                      </Heading>
                      <Text type="supporting" color="secondary">
                        When the default models are selected, requests route
                        through dedicated tagged application profiles (
                        <Code size="inherit">skilling-socratic-v2</Code>,{" "}
                        <Code size="inherit">skilling-synthesis-v2</Code>,{" "}
                        <Code size="inherit">skilling-extraction-v3</Code>) for AWS
                        cost attribution.
                      </Text>
                    </VStack>
                  </Card>

                  <VStack gap={2}>
                    <Heading level={4}>
                      Expanding Allowed Bedrock Families (Optional)
                    </Heading>
                    <Text type="supporting" color="secondary">
                      To permit additional families (such as Claude Opus or Meta
                      Llama), update <Code size="inherit">bedrockFoundationResources</Code>{" "}
                      and the filter in{" "}
                      <Code size="inherit">modelCatalog.ts</Code>, then redeploy{" "}
                      <Code size="inherit">SkillingAppStack</Code>.
                    </Text>
                    <CodeBlock
                      language="ts"
                      title="infra/lib/appStack.ts"
                      code={BEDROCK_IAM_SNIPPET}
                      size="sm"
                      width="100%"
                      isWrapped
                    />
                  </VStack>

                  {!isCloud ? (
                    <VStack gap={2}>
                      <Heading level={4}>Local Bedrock Setup</Heading>
                      <CodeBlock
                        language="bash"
                        title=".env (local Bedrock)"
                        code={BEDROCK_LOCAL_ENV}
                        size="sm"
                        width="100%"
                        isWrapped
                      />
                    </VStack>
                  ) : null}
                </VStack>
              ) : null}

              {activeTab === "openrouter" ? (
                <VStack gap={4}>
                  <VStack gap={2}>
                    <Heading level={3}>OpenRouter Multi-Provider Access</Heading>
                    <Text color="secondary">
                      Selecting <Code size="inherit">OpenRouter</Code> routes
                      requests directly to{" "}
                      <Code size="inherit">https://openrouter.ai/api/v1</Code>.
                      The Model dropdown fetches OpenRouter&apos;s live catalog
                      with context windows and per-million-token pricing (even
                      before adding a key), filtering out non-text media models.
                    </Text>
                  </VStack>

                  <VStack gap={2}>
                    <Heading level={4}>
                      {isCloud
                        ? "AWS Cloud Setup (SSM SecureString)"
                        : "AWS Cloud Setup (When Deployed)"}
                    </Heading>
                    <Text type="supporting" color="secondary">
                      Store your OpenRouter key under its dedicated SSM path.
                      Lambda caches SSM provider secrets for up to 10 minutes (
                      <Code size="inherit">SSM_CACHE_TTL_MS</Code>).
                    </Text>
                    <CodeBlock
                      language="bash"
                      title="AWS CLI"
                      code={OPENROUTER_SSM_SNIPPET}
                      size="sm"
                      width="100%"
                      isWrapped
                    />
                  </VStack>

                  <VStack gap={2}>
                    <Heading level={4}>Local Setup</Heading>
                    <Text type="supporting" color="secondary">
                      Paste your key in{" "}
                      <Code size="inherit">
                        Provider Credentials -&gt; OpenRouter API Key
                      </Code>{" "}
                      or configure <Code size="inherit">.env</Code>:
                    </Text>
                    <CodeBlock
                      language="plaintext"
                      title=".env"
                      code={OPENROUTER_LOCAL_ENV}
                      size="sm"
                      width="100%"
                      isWrapped
                    />
                  </VStack>
                </VStack>
              ) : null}

              {activeTab === "external" ? (
                <VStack gap={4}>
                  <VStack gap={2}>
                    <Heading level={3}>
                      Gemini, Anthropic & OpenAI-Compatible APIs
                    </Heading>
                    <Text color="secondary">
                      Gemini, Anthropic, OpenAI, Groq, Together, Fireworks,
                      DeepSeek, and local Ollama all fetch their live{" "}
                      <Code size="inherit">/models</Code> lists once configured.
                      Before a key is set, curated defaults are shown.
                    </Text>
                  </VStack>

                  <VStack gap={2}>
                    <Heading level={4}>AWS SSM Parameter Paths (Cloud)</Heading>
                    <Text type="supporting" color="secondary">
                      In cloud mode, OpenAI-compatible endpoints are restricted
                      to HTTPS hosts in{" "}
                      <Code size="inherit">OPENAI_ALLOWED_HOSTS</Code> and the
                      built-in allowlist (OpenAI, OpenRouter, Gemini OpenAI,
                      Groq, Together, Fireworks, DeepSeek).
                    </Text>
                    <CodeBlock
                      language="bash"
                      title="AWS CLI"
                      code={EXTERNAL_SSM_SNIPPET}
                      size="sm"
                      width="100%"
                      isWrapped
                    />
                  </VStack>

                  <VStack gap={2}>
                    <Heading level={4}>Local Ollama (No API Key)</Heading>
                    <CodeBlock
                      language="bash"
                      title="Local Ollama"
                      code={OLLAMA_SNIPPET}
                      size="sm"
                      width="100%"
                      isWrapped
                    />
                  </VStack>
                </VStack>
              ) : null}
            </VStack>
          </LayoutContent>
        }
        footer={
          <LayoutFooter hasDivider>
            <HStack hAlign="end" width="100%">
              <Button
                label="Done"
                variant="secondary"
                onClick={() => onOpenChange(false)}
              />
            </HStack>
          </LayoutFooter>
        }
      />
    </Drawer>
  );
}
