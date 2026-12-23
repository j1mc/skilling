# Skilling

Skilling is a personal study app for learning complex topics and actually remembering them.

Instead of just giving you long AI explanations to read and forget, it combines three things in one
place:

1. **A tutor (`/learn`)** that teaches by having a back-and-forth conversation with you, one
   question at a time.
2. **A flashcard deck (`/review`)** built automatically from the questions you struggled with
   during your study sessions.
3. **A personal reference library (`/kb`)** that organizes what you've learned into practical
   how-to guides, plain-English concept explainers, quick reference sheets, and a glossary.

You can run Skilling completely on your own computer, or host a private copy for yourself on AWS.

---

## What Is It Useful For?

Skilling is most helpful when you are trying to really learn a subject—not just look up a quick
fact, but understand how something works well enough to use it on your own:

- Learning a new technology, programming language, or tool from the ground up
- Preparing for technical interviews or exams where you have to explain *why* things work
- Digging into tricky subjects (like networking, databases, or system troubleshooting) where
  surface-level familiarity isn't enough

---

## Why Would You Want to Use It?

When you ask a normal AI chatbot to explain a topic, it usually gives you a polished,
five-paragraph answer. It feels great while you're reading it—everything makes sense on the screen.
Two days later, though, the chat thread is buried and you'd struggle to explain the idea from
scratch.

Reading a good explanation feels like learning, even when nothing stuck.

Skilling flips that around:

- **You do the thinking:** Instead of lecturing, the tutor asks you what *you* think will happen
  next, or why something works the way it does, and nudges you when you get stuck.
- **Your blind spots become your review list:** When you miss a question or mix two ideas up,
  Skilling remembers. At the end of a session, it turns those exact weak spots into flashcards so
  you can practice them over the next few days and weeks.
- **Your study sessions turn into clean notes:** Rather than scrolling through old chat logs to
  find that one command or explanation from last week, Skilling builds a clean, searchable library
  of guides and reference pages from the topics you've studied.

---

## What Makes It Different?

### Compared to Normal AI Chat (ChatGPT, Claude)

- **It finds your starting point first:** When you start a new topic, the tutor asks a few quick
  questions to see what you already know, so you don't waste time reviewing the basics.
- **One question at a time:** The tutor asks a single question and waits for your answer. There are
  no walls of text.
- **It tracks your progress across sub-topics:** Skilling breaks a big subject into smaller pieces
  and tracks your comfort level on each one (from `0` — brand new, up to `5` — you could teach it
  to someone else).
- **Easy to pause and pick back up:** You can stop after ten minutes, save flashcards from what you
  covered, and pick up right where you left off next week.

### Compared to Flashcard Apps (Anki, Quizlet, AI Card Generators)

- **Cards fix your mistakes instead of repeating them:** Many AI flashcard tools just copy your
  chat conversation onto cards—which means if your answer was half-wrong, your flashcard is
  half-wrong too. Skilling looks at what the tutor marked right or wrong and writes the *corrected*
  explanation on the back of the card.
- **Smart review scheduling:** Skilling spaces out your reviews automatically—showing you new or
  shaky cards more often, and pushing cards you know well further into the future.

### Compared to Note Apps (Obsidian, Notion)

Instead of dumping everything into one long document, Skilling organizes your notes into four clear
formats:

- **Tasks:** Step-by-step walkthroughs for solving a problem or completing a procedure, with
  checklists and *"if you see X, try step Y"* branches.
- **Concepts:** Plain-English explanations of how something works, common misunderstandings
  (calling out the ones that tripped you up in your sessions), and quick self-check questions.
- **References:** Quick lookup pages (similar to `man` pages) for commands, config files, and
  tables that are shared across all your study topics.
- **Glossary:** Short definitions of terms and acronyms that automatically show up as hover
  tooltips whenever those words appear in your other notes.

---

## Why Might You *Not* Want to Use It?

Skilling isn't the right fit for every kind of learning:

- **You just want a quick answer right now:** Being quizzed takes more effort and time than reading
  a summary. (You can always type `just tell me` during a session when you want a direct answer,
  or ask a quick one-off question on `/learn`, but if you never want to be quizzed, a regular
  chatbot is much faster.)
- **You prefer writing and organizing your own notes by hand:** Skilling generates structured
  pages from your study sessions rather than acting as a blank Markdown notebook.
- **You want shared decks, social features, or a mobile app:** Skilling is built for a single
  person studying in a web browser.
- **You don't want to connect an AI provider:** Skilling needs an AI model behind the scenes (via
  an API key from Gemini, Anthropic, OpenRouter, or OpenAI, an AWS Bedrock account, or a local
  model running through Ollama). In addition, small local models don't grade answers or write
  reference pages as reliably as larger models like Claude Sonnet or Gemini Pro.

---

## Useful Commands During a Study Session

While chatting with the tutor in `/learn`, you can type (or click):

| Command | What It Does |
| --- | --- |
| `show progress` | Shows your skill map and how close you are to finishing the topic |
| `harder` / `easier` | Adjusts how challenging the tutor's questions are |
| `just tell me` | Skips the guessing game for one turn and gives you a direct explanation |
| `save state` | Exports a small text block of your progress that you can save anywhere |
| `resume from: <block>` | Restores a topic from a saved progress block |

---

## Getting Started on Your Computer

### What You Need

- [Node.js](https://nodejs.org/) (version `22.14.0` or newer; Node 26 LTS is used in CI and AWS Lambda) and `npm`
- An API key from Google Gemini, Anthropic, OpenRouter, or OpenAI—or a free local model running via
  [Ollama](https://ollama.com/)

### 1. Install and set up

```bash
npm install
cp .env.example .env
```

You can either paste an API key into `.env` or leave `.env` alone and enter your key inside the app
under **Settings (`/settings`)**:

```ini
LLM_PROVIDER=gemini
LLM_MODEL=gemini-2.5-pro
GEMINI_API_KEY=your-key-here
```

If you want to run everything locally with **Ollama**, install a model (`ollama pull llama3.2`),
start the app, open **Settings (`/settings`)**, choose **OpenAI / Local Ollama**, and set the Base
URL to `http://localhost:11434/v1`.

### 2. Start the app

```bash
npm run dev
```

Then open `http://localhost:5173` in your browser. Your topics, flashcards, and Knowledgebase pages
are saved locally in `./data/skilling.db`.

---

## Deploy to AWS

This creates a private copy in your own AWS account, which costs money to run. You need an AWS
account with administrator access, [AWS CLI v2](https://aws.amazon.com/cli/), and Node.js as above.

```bash
git clone https://github.com/j1mc/skilling.git
cd skilling
npm ci
aws login
npm run deploy:aws -- --email you@yourdomain.com
```

The command checks your account, asks you to confirm, deploys, and prints your app's address. It
emails you a temporary password for your first sign-in. See the
[AWS deployment guide](docs/src/content/docs/deployment/aws.md) for options.

---

## Helpful Commands & Further Reading

| Command | Description |
| --- | --- |
| `npm run dev` | Start the local app in development mode |
| `npm run build` | Build the production web app into `dist/` |
| `npm start` | Run the built production app on `http://127.0.0.1:3001` |
| `npm test` | Run the automated test suite |
| `npm run typecheck` | Check TypeScript types across the project |
| `npm run doctor` | Check UI components against Astryx design rules |
| `npm run db:export` | Export a backup of your database to `data/*.json.gz` (without API keys) |
| `npm run db:import-snapshot` | Restore your database from a `.json.gz` backup file |

- **Setting up AI models & providers:** See
  [docs/models-and-providers.md](docs/models-and-providers.md) for configuring Gemini, Anthropic,
  OpenRouter, OpenAI, local Ollama, or Amazon Bedrock.
- **Hosting on AWS (optional):** See [Deploy to AWS](#deploy-to-aws) below.
- **Git commits:** [.githooks/commit-msg](.githooks/commit-msg) checks that commit messages wrap at
  72 characters.

## Misc

It is named Skilling as a nod to the beloved (now retired) Chicago weatherman,
[Tom Skilling](https://en.wikipedia.org/wiki/Tom_Skilling) combined with the idea of developing ones
own skills.


## License

AGPLv3
