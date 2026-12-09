---
title: Local Deployment
description: Install, configure, run, test, and back up Skilling locally on Node.js and SQLite.
---

Skilling runs completely on your workstation with local SQLite storage (`better-sqlite3`), zero AWS dependencies required, and optional cloud or local Ollama AI models.

## Prerequisites

- **Node.js**: `22.14.0` or newer (supports `^22.14.0 || ^24.0.0 || >=26.0.0`; Node 26 LTS is used in CI and AWS Lambda).
- **`npm`**: Included with Node.js.
- **AI model access**: An API key for Gemini, OpenRouter, Anthropic, or OpenAI, AWS Bedrock credentials, or a local model served via [Ollama](https://ollama.com/).

## 1. Install Dependencies & Configure `.env`

```bash
npm install
cp .env.example .env
```

`.env.example` defines the local server port, SQLite file path, and default provider environment variables:

```ini
# Server
PORT=3001
SKILLING_DB_PATH=./data/skilling.db

# Active LLM Provider: bedrock | openrouter | gemini | anthropic | openai_compatible
LLM_PROVIDER=gemini
LLM_MODEL=gemini-2.5-pro

# Provider API Keys
OPENROUTER_API_KEY=
GEMINI_API_KEY=
ANTHROPIC_API_KEY=
OPENAI_API_KEY=

# OpenAI cloud (https://api.openai.com/v1) or local Ollama (http://localhost:11434/v1)
OPENAI_BASE_URL=https://api.openai.com/v1
```

You can store provider API keys in `.env` or leave them blank and configure them inside the app under **Settings (`/settings`)**, which saves them locally in SQLite `app_settings`. On startup, `src/server/index.ts` loads `.env` from the repository root automatically via `process.loadEnvFile`.

### Using Local Ollama Instead of a Cloud API

```bash
ollama pull llama3.2
```

Start Skilling, open **Settings (`/settings`)**, select **OpenAI / Local Ollama** (`openai_compatible`), set the Base URL to `http://localhost:11434/v1` (no API key is required for localhost endpoints in local mode), and click **Refresh models**. See [Models, Providers & Credentials](/skilling/guides/models-and-providers/) for provider details and fallback model recommendations.

## 2. Run in Development Mode

```bash
npm run dev
```

`npm run dev` executes `scripts/dev.mjs`, which spawns two coordinated processes:

- `npm run dev:server`: runs `tsx watch src/server/index.ts`, listening on `http://127.0.0.1:3001` (or `HOST` / `PORT` from `.env`).
- `npm run dev:client`: starts the Vite dev server on `http://localhost:5173`. `vite.config.ts` proxies all `/api` requests to `http://127.0.0.1:${PORT || 3001}`.

Open `http://localhost:5173` in your browser. Your topics, sessions, flashcards, Knowledgebase pages, and settings are persisted in `./data/skilling.db` (or `SKILLING_DB_PATH`).

## 3. Build & Run Production Mode Locally

To test or self-host the compiled SPA and API server as a single process:

```bash
npm run build
npm start
```

- `npm run build` runs `tsc --noEmit && vite build`, emitting static frontend assets into `dist/`.
- `npm start` launches `NODE_ENV=production tsx src/server/index.ts`. When `NODE_ENV=production` and `SKILLING_CLOUD_MODE` is not `"true"`, `src/server/index.ts` serves `dist/` directly alongside `/api/*` at `http://127.0.0.1:3001`.

## 4. Verification Commands

| Command | Purpose |
| :--- | :--- |
| `npm run typecheck` | Run strict TypeScript typechecking (`tsc --noEmit`) |
| `npm test` | Run the Vitest unit and integration test suite |
| `npm run build` | Typecheck and build the production Vite SPA into `dist/` |
| `npm run doctor` | Validate the built `dist/` bundle with Astryx doctor |

## 5. Export & Restore Local Snapshots

`src/server/db/snapshotCli.ts` exports and imports portable JSON/gzip snapshots of your SQLite (or DSQL) data without copying stored `api_key_*` secrets:

```bash
# Export to data/skilling-snapshot-YYYY-MM-DD.json.gz (or pass a custom path)
npm run db:export

# Restore from a snapshot file
npm run db:import-snapshot -- data/skilling-snapshot-2026-12-08.json.gz
```

Passing a `.json` path writes uncompressed formatted JSON; any other filename writes gzip-compressed `.json.gz`.

## Related Documentation

- [Models, Providers & Credentials](/skilling/guides/models-and-providers/) — configure Gemini, Anthropic, OpenRouter, OpenAI-compatible endpoints, Bedrock, and Ollama.
- [AWS Serverless Deployment](/skilling/deployment/aws/) — move from local SQLite to Aurora DSQL, Cognito MFA, Lambda, and CloudFront.
- [Architecture & Operations](/skilling/reference/architecture-and-operations/) — inspect database drivers, health endpoints, and rate limits.
