# Models, Providers & Credential Setup

Skilling supports five top-level AI providers across **AWS Cloud Mode** and **Local Development Mode**:

| Provider ID | Purpose | Credential Source (Cloud Mode) | Credential Source (Local Mode) |
| :--- | :--- | :--- | :--- |
| `bedrock` | US cross-region inference profiles via Bedrock Converse | Lambda IAM execution role | `AWS_PROFILE` / AWS env credentials |
| `openrouter` | Multi-provider catalog (`https://openrouter.ai/api/v1`) | SSM `/skilling/prod/providers/openrouter/api-key` | Settings DB or `OPENROUTER_API_KEY` |
| `gemini` | Direct Google Gemini API (`@google/genai`) | SSM `/skilling/prod/providers/gemini/api-key` | Settings DB or `GEMINI_API_KEY` |
| `anthropic` | Direct Anthropic Messages API (`@anthropic-ai/sdk`) | SSM `/skilling/prod/providers/anthropic/api-key` | Settings DB or `ANTHROPIC_API_KEY` |
| `openai_compatible` | OpenAI, Groq, DeepSeek, Together, Fireworks, or local Ollama | SSM `/skilling/prod/providers/openai/api-key` + allowlisted HTTPS host | Settings DB or `OPENAI_API_KEY` + `OPENAI_BASE_URL` |

---

## How Model Discovery & Selection Work

1. **Searchable Dropdown in Settings (`/settings`):**
   - Selecting any **Active provider** or **Fallback provider** calls `GET /api/settings/models?provider=...`.
   - Models are grouped into **Recommended for Skilling**, **All Available Models**, and a **Custom model ID...** escape hatch for preview slugs or Bedrock inference profile ARNs.
   - Use **Refresh models** (`?refresh=1`) to bypass the 10-minute server-side catalog cache (`600s` TTL).
2. **Automatic Fallback & Task Routing:**
   - **Zero-byte failover:** When a **Fallback provider** + **Fallback model** is configured, Skilling fails over automatically before the first streamed token if the primary provider throttles, times out (`12s` TTFB), or trips the 3-failure circuit breaker (`60s` cooldown).
   - **Bedrock task defaults:** On Bedrock, all tasks (Socratic tutoring, KB synthesis, and flashcard extraction) default to `us.amazon.ergo-1.0` unless overridden in Settings or via `LLM_MODEL` / `LLM_MODEL_SOCRATIC` / `LLM_MODEL_EXTRACTION` / `LLM_MODEL_SYNTHESIS`. When default models are active, requests route through cost-tagged application inference profiles (`skilling-socratic-v2`, `skilling-synthesis-v2`, `skilling-extraction-v3`).

---

## How Session Flashcards Are Extracted

**End Session & Extract Cards** sends the session transcript to the extraction model with:

- **Labelled speakers:** tutor vs. learner turns, so the learner's words are never treated as the answer key.
- **The tutor's live verdict on every learner reply** (`passed`, `failed`, `misconception_flagged`, `no_attempt`, `unassessed`), taken from the skill-check and misconception patches the tutor recorded during the session.
- **Recorded misconceptions** and each subskill's current level.

The extractor writes every card back as the correct expert answer. Wrong or "I don't know" replies become cards whose back is the correction. Each card also reports an `answerBasis` and a `confidence` score. Before cards are saved, `src/server/flashcards/extractionQuality.ts` drops cards with confidence below `0.6`, non-answer backs, backs that restate a learner reply graded wrong, and duplicate fronts.

Because extraction writes answers from the model's own knowledge, use a strong model (Sonnet tier) for it. Small models such as Nova Lite tend to produce confidently wrong cards.

---

## Amazon Bedrock Setup & Allowed Model Families

Skilling discovers `ACTIVE` US cross-region inference profiles dynamically via `bedrock:ListInferenceProfiles` and filters the dropdown to the foundation model families authorized in `infra/lib/appStack.ts` (`SkillingApiRuntimePolicy`):

- `amazon.ergo-*` (default for Socratic, synthesis, and extraction; 5-minute prompt caching enabled)
- `anthropic.claude-sonnet-*` (1-hour prompt caching enabled)
- `anthropic.claude-haiku-*`
- `amazon.nova-*` (5-minute prompt caching enabled: Pro, Lite, Micro, Premier)
- `deepseek.*`, `mistral.*`, `google.gemma-*`

Media-only models (`canvas`, `reel`, `sonic`, `embed`, `moderation`) and non-allowlisted families are automatically excluded so every model shown in the dropdown is callable by the Lambda execution role.

### Adding Additional Bedrock Model Families (Optional)

1. Update `bedrockFoundationResources` in `infra/lib/appStack.ts`.
2. Add the matching prefix to `ALLOWED_BEDROCK_PREFIXES` in `src/server/llm/modelCatalog.ts`.
3. Redeploy `SkillingAppStack` via CDK.

---

## OpenRouter Setup

Selecting **OpenRouter** automatically targets `https://openrouter.ai/api/v1` and fetches OpenRouter's live text-model catalog with context windows and per-million-token pricing (even before an API key is stored).

### Cloud Mode (AWS SSM Parameter Store)

```bash
aws ssm put-parameter \
  --region us-east-1 \
  --name /skilling/prod/providers/openrouter/api-key \
  --type SecureString \
  --value "sk-or-v1-..." \
  --overwrite
```

> Lambda caches `/skilling/prod/providers/*` parameters for up to 10 minutes (`SSM_CACHE_TTL_MS=600000`). Wait up to 10 minutes after adding a parameter before testing in Settings (or redeploy/recycle the Lambda execution environment).

### Local Development Mode

Enter your OpenRouter key under **Settings -> Provider Credentials -> OpenRouter API Key**, or set it in `.env`:

```plaintext
LLM_PROVIDER=openrouter
LLM_MODEL=anthropic/claude-sonnet-4.6
OPENROUTER_API_KEY=sk-or-v1-...
```

---

## Gemini, Anthropic Direct & OpenAI-Compatible Endpoints

### Cloud Mode (AWS SSM Parameter Store)

```bash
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

In cloud mode, `openai_compatible` base URLs are restricted by SSRF protections in `src/server/settings/urlAllowlist.ts` to allowlisted HTTPS endpoints (`api.openai.com`, `openrouter.ai`, `generativelanguage.googleapis.com/v1beta/openai`, `api.groq.com`, `api.together.xyz`, `api.fireworks.ai`, `api.deepseek.com`, or operator-supplied `OPENAI_ALLOWED_HOSTS` / `/skilling/prod/providers/openai/base-url`).

### Local Ollama

```bash
ollama pull llama3.2
```

In local mode, select **OpenAI / Local Ollama**, set Base URL to `http://localhost:11434/v1` (no API key required), and click **Refresh models** to populate your pulled local models.
