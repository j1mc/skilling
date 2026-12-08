---
title: Models, Providers & Credentials
description: Configure Amazon Bedrock, OpenRouter, Gemini, Anthropic, OpenAI-compatible APIs, and local Ollama in Local and AWS Cloud modes.
---

Skilling supports five top-level AI providers across **Local Development Mode** and **AWS Cloud Mode**:

| Provider ID | Purpose | Credential Source (Cloud Mode) | Credential Source (Local Mode) |
| :--- | :--- | :--- | :--- |
| `bedrock` | US cross-region inference profiles via Bedrock Converse | Lambda IAM execution role | `AWS_PROFILE` / AWS env credentials |
| `openrouter` | Multi-provider catalog (`https://openrouter.ai/api/v1`) | SSM `/skilling/prod/providers/openrouter/api-key` | Settings DB or `OPENROUTER_API_KEY` |
| `gemini` | Direct Google Gemini API (`@google/genai`) | SSM `/skilling/prod/providers/gemini/api-key` | Settings DB or `GEMINI_API_KEY` |
| `anthropic` | Direct Anthropic Messages API (`@anthropic-ai/sdk`) | SSM `/skilling/prod/providers/anthropic/api-key` | Settings DB or `ANTHROPIC_API_KEY` |
| `openai_compatible` | OpenAI, Groq, DeepSeek, Together, Fireworks, or local Ollama | SSM `/skilling/prod/providers/openai/api-key` + allowlisted HTTPS host | Settings DB or `OPENAI_API_KEY` + `OPENAI_BASE_URL` |

## Model Discovery, Failover & Task Routing

1. **Searchable Model Dropdown (`/settings`)**:
   - Selecting an **Active provider** or **Fallback provider** calls `GET /api/settings/models?provider=...`.
   - Models are grouped into **Recommended for Skilling**, **All Available Models**, and a **Custom model ID...** input for preview slugs or Bedrock inference profile ARNs.
   - Click **Refresh models** (`?refresh=1`) to bypass the 10-minute server-side catalog cache (`600s` TTL in `src/server/llm/modelCatalog.ts`).
2. **Zero-Byte Failover**:
   - When a **Fallback provider** and **Fallback model** are configured, Skilling fails over automatically before the first streamed token if the primary provider throttles, exceeds the `12s` TTFB timeout, or trips the 3-failure circuit breaker (`60s` cooldown).
3. **Bedrock Task Defaults & Cost-Tagged Inference Profiles**:
   - On Bedrock, Socratic tutoring, KB synthesis, and flashcard extraction all default to `us.amazon.ergo-1.0` unless overridden in Settings or via `LLM_MODEL` / `LLM_MODEL_SOCRATIC` / `LLM_MODEL_EXTRACTION` / `LLM_MODEL_SYNTHESIS`.
   - Default Bedrock tasks route through cost-tagged application inference profiles provisioned in `infra/lib/statefulStack.ts`: `skilling-socratic-v2`, `skilling-synthesis-v2`, and `skilling-extraction-v3`.

## Flashcard Extraction Quality Filtering

**End Session & Extract Cards** sends the session transcript with labeled tutor/learner turns, recorded misconceptions, subskill levels, and the tutor's live verdict (`passed`, `failed`, `misconception_flagged`, `no_attempt`, `unassessed`). Before saving cards, `src/server/flashcards/extractionQuality.ts` drops entries with confidence below `0.6` (`MIN_CARD_CONFIDENCE`), non-answer backs, backs that echo a learner reply graded wrong, and duplicate fronts. Using a strong model (such as `us.amazon.ergo-1.0`, `anthropic/claude-sonnet-4.6`, or `gemini-2.5-pro`) yields more accurate corrections than smaller models.

## Amazon Bedrock Setup & Allowlisted Families

Skilling dynamically discovers `ACTIVE` US cross-region inference profiles via `bedrock:ListInferenceProfiles` and filters them to foundation families authorized by `SkillingApiRuntimePolicy` in `infra/lib/appStack.ts` (`bedrockFoundationResources`) and `ALLOWED_BEDROCK_PREFIXES` in `src/server/llm/modelCatalog.ts`:

- `amazon.ergo-*` (5-minute prompt caching enabled)
- `anthropic.claude-sonnet-*` (1-hour prompt caching enabled)
- `anthropic.claude-haiku-*`
- `amazon.nova-*` (5-minute prompt caching enabled)
- `deepseek.*`, `mistral.*`, `google.gemma-*`

Media-only models (`canvas`, `reel`, `sonic`, `embed`, `moderation`) are excluded automatically. To permit additional Bedrock model families in AWS mode, update both `bedrockFoundationResources` in `infra/lib/appStack.ts` and `ALLOWED_BEDROCK_PREFIXES` in `src/server/llm/modelCatalog.ts`, then redeploy `SkillingAppStack`.

## External API Providers (OpenRouter, Gemini, Anthropic, OpenAI-Compatible)

### AWS Cloud Mode (SSM Parameter Store)

In cloud mode, API keys are read-only in the UI and loaded from AWS Systems Manager Parameter Store (`SecureString`):

```bash
aws ssm put-parameter --region us-east-1 \
  --name /skilling/prod/providers/openrouter/api-key \
  --type SecureString --value "sk-or-v1-..." --overwrite

aws ssm put-parameter --region us-east-1 \
  --name /skilling/prod/providers/gemini/api-key \
  --type SecureString --value "AIza..." --overwrite

aws ssm put-parameter --region us-east-1 \
  --name /skilling/prod/providers/anthropic/api-key \
  --type SecureString --value "sk-ant-..." --overwrite

aws ssm put-parameter --region us-east-1 \
  --name /skilling/prod/providers/openai/api-key \
  --type SecureString --value "sk-..." --overwrite
```

Lambda caches `/skilling/prod/providers/*` values for 10 minutes (`SSM_CACHE_TTL_MS=600000`).

For SSRF protection in cloud mode, `src/server/settings/urlAllowlist.ts` restricts `openai_compatible` base URLs to HTTPS endpoints on an explicit allowlist (`api.openai.com`, `openrouter.ai`, `generativelanguage.googleapis.com/v1beta/openai`, `api.groq.com`, `api.together.xyz`, `api.fireworks.ai`, `api.deepseek.com`) plus any operator-supplied `OPENAI_ALLOWED_HOSTS` or SSM `/skilling/prod/providers/openai/base-url`.

### Local Mode & Local Ollama

In [Local Deployment](/skilling/deployment/local/), paste keys in `.env` or save them inside **Settings (`/settings`)**:

```ini
LLM_PROVIDER=openrouter
LLM_MODEL=anthropic/claude-sonnet-4.6
OPENROUTER_API_KEY=sk-or-v1-...
```

For local Ollama, pull a model (`ollama pull llama3.2`), choose **OpenAI / Local Ollama** in **Settings (`/settings`)**, set Base URL to `http://localhost:11434/v1` (no API key required), and click **Refresh models**.

## Related Guides

- [Local Deployment](/skilling/deployment/local/) — `.env` setup, Vite dev proxy, and SQLite persistence.
- [AWS Serverless Deployment](/skilling/deployment/aws/) — Bedrock IAM permissions, CDK parameters, and cloud rollouts.
