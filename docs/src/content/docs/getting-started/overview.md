---
title: Study Workflow Overview
description: How Skilling combines Socratic tutoring, FSRS flashcards, and a structured Knowledgebase.
---

Skilling is a single-user study workspace built around active recall rather than passive reading. Instead of handing you multi-paragraph summaries that fade quickly, it connects four views in one application:

1. **Socratic Studio (`/learn`)**: Diagnoses what you already know, breaks a topic into subskills tracked from level `0` (brand new) to `5` (ready to teach), and asks one question at a time.
2. **Flashcard Deck (`/review` and `/review/study`)**: Turns missed questions and recorded misconceptions into expert-corrected flashcards scheduled with FSRS spaced repetition.
3. **Knowledgebase (`/kb`)**: Synthesizes your mastered subskills into structured **Tasks**, **Concepts**, **References**, and **Glossary** entries with hover tooltips.
4. **Settings (`/settings`)**: Configures active and fallback AI providers, per-task model overrides, FSRS retention presets (`standard`, `strict`, `rapid`), auto-commit behavior, and Astryx UI themes.

## In-Session Tutor Commands

While chatting with the tutor in `/learn`, you can type or select any of these commands:

| Command | Behavior |
| :--- | :--- |
| `show progress` | Displays your current skill map and remaining subskills |
| `harder` / `easier` | Adjusts the difficulty of upcoming tutor questions |
| `just tell me` | Gives a direct explanation for the current turn without quizzing |
| `save state` | Exports a portable progress block you can store outside the session |
| `resume from: <block>` | Restores a study topic from a previously exported progress block |

## End-of-Session Extraction & Knowledge Synthesis

- Selecting **End Session & Extract Cards** grades learner turns using the tutor's recorded skill-check verdicts (`passed`, `failed`, `misconception_flagged`, `no_attempt`, `unassessed`) and drops low-confidence or echo answers before saving flashcards.
- Once subskills reach synthesis readiness, Skilling plans Knowledgebase coverage gaps (`POST /api/kb/plan`) and synthesizes typed KB pages (`POST /api/kb/generate`) backed by revision history and full-text search.

## Next Steps

- Run Skilling on your own machine with the [Local Deployment Guide](/skilling/deployment/local/).
- Host a private copy on AWS with the [AWS Serverless Deployment Guide](/skilling/deployment/aws/).
- Configure AI models and API credentials in [Models, Providers & Credentials](/skilling/guides/models-and-providers/).
- Review runtime internals in [Architecture & Operations](/skilling/reference/architecture-and-operations/).
