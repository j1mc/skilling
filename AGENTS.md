# AGENTS.md

Project-specific guidance for AI coding agents.

<!-- ASTRYX:START -->
Astryx v0.7.19 · 174 components
CLI: run every command as `npx astryx <cmd>` (shown below as `astryx ...`).

SETUP (once, in app entry e.g. main.tsx) — without these, components render unstyled:
  import "@astryxdesign/core/reset.css";
  import "@astryxdesign/core/astryx.css";

WORKFLOW — start every page from a template, never from scratch:
1. `astryx build "<idea>"` — names the template to scaffold from and the parts it lacks.
2. `astryx template <name> <path>` — scaffold it; keep its frame, gap and padding; replace the content.
3. `astryx component <Name>` to read props before using one; `astryx template <Block>` prints a block example to read for a part it lacks. Astryx names differ from other libraries: buttons, badges, tokens and tabs take their text in `label` (Text, Heading and Link take children), booleans start with `is` or `has` (`isOpen`, `isDisabled`), and every input takes `value` and `onChange`.
Changing an existing page? Keep it: skip step 2 and add components inside its sections; read a block example when it helps.
Before you deliver a build, run `astryx doctor --built <dir>`; don't deliver it if it fails.
When asked to share a page as one file, run `astryx experimental export <page.tsx>`: the file opens anywhere and its controls work; `--reverse` gets the source back.

RULES:
- No <div> — components handle all layout and spacing.
- Read `astryx docs layout` before changing a template's frame.
- Dense data = rows (Table, List/Item), not Card-wrapped lists. Badge = counts only.
- Style with component props first, then the xstyle prop / StyleX tokens. No raw hex/px.
- Palettes and custom colors go through the theme, never :root overrides; so does a denser or roomier app, never gap and padding changes page by page. A change to one kind of part (the sidebar, its selected item, the gaps in a form) is a theme change too, not props on one page. Run `astryx theme add <slug>` to import; in code, extend an imported theme to customize it; `theme eject <slug>` only forks source. See `astryx docs theme`.
- SELF-CHECK: re-read the file; replace any className=, style={{…}}, raw <div>/<span>, imported .css/@apply, or hardcoded #hex/px with the component or the xstyle prop + a token.

`astryx help` lists every command. Key ones beyond the workflow:
  search "<query>"   find any component / hook / doc / template
  discover <words>   integrations you could add
  docs <topic>       getting-started, principles, tokens, theme … (`astryx docs` lists all)
  docs cli           commands and API reference
  docs authoring     build an integration package, and every field it holds
  upgrade --from <old version> --apply   run after a dependency bump
To remove this block, run `astryx init --remove-agents`, which removes it from the agent files at the project root and in the folder you run it in; from any other file it leaves, delete everything from ASTRYX:START to ASTRYX:END.
<!-- ASTRYX:END -->

## Commits

`.githooks/commit-msg` rejects messages that exceed 72 columns: the subject
line is a hard 72, body lines wrap at 72 (long unbreakable tokens such as URLs
are allowed), and a blank line must separate subject from body. `core.hooksPath`
points at `.githooks/` and `npm install` re-applies it via the `prepare` script,
so a fresh clone or worktree is covered. Write the message wrapped at 72 rather
than retrying: the hook prints the offending line numbers and lengths.

## Repository Invariants

- **Intentional toolchain setup:** `@typescript/typescript6` is intentionally kept
  alongside `typescript` v7 in root `devDependencies` for `astryx doctor`
  core-props checks. `npx --no-install astryx doctor --built src/client` in
  `.github/workflows/ci.yml` and `.github/workflows/deploy.yml` is an intentional
  JSX source-purity check asserted by `tests/docs-ci-contract.test.ts`.
- **Never expose server secrets via `VITE_*`:** Vite inlines all `VITE_*` env
  vars into the public browser bundle (`dist/`). Edge/origin secrets such as
  `ORIGIN_VERIFY_SECRET` belong strictly in CDK/CloudFront/Lambda configuration,
  never in the SPA build.
- **CDK workspace & GitHub OIDC:** `infra/` has its own `package-lock.json` and
  `cdk.json` — run `npm --prefix infra ci` and invoke `cdk` from `infra/`. Always
  run `cdk diff` before `cdk deploy` against live stacks so omitted `-c` flags do
  not drop live settings (`allowedCognitoSub`, `reservedConcurrency`,
  `originVerifySecret`, CloudFront domain/distribution ID). Preserve paired
  `skilling:githubRepositoryOwnerId` and `skilling:githubRepositoryId` when
  updating GitHub OIDC roles, and prefer creating the
  `token.actions.githubusercontent.com` OIDC provider outside CDK rather than
  passing a one-off `-c skilling:createGithubOidcProvider=true` flag that
  `.github/workflows/deploy.yml` would remove on the next deploy.
