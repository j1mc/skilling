import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const docsDir = path.resolve(__dirname, "..");
const repoRoot = path.resolve(docsDir, "..");
const distDir = path.join(docsDir, "dist");

let buildAttempted = false;
let buildError = null;

function collectHtmlFiles(dir) {
  if (!fs.existsSync(dir)) return [];
  const results = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectHtmlFiles(fullPath));
    } else if (entry.isFile() && entry.name.endsWith(".html")) {
      results.push(fullPath);
    }
  }
  return results;
}

function readBuiltHtml(routePath) {
  assert.equal(
    buildAttempted,
    true,
    "Expected docs Starlight build to run (missing docs/package.json)"
  );
  assert.equal(
    buildError,
    null,
    `Expected npm run build in docs/ to succeed: ${buildError}`
  );
  const fullPath = path.join(distDir, routePath);
  assert.ok(
    fs.existsSync(fullPath),
    `Expected built HTML file to exist at docs/dist/${routePath}`
  );
  return fs.readFileSync(fullPath, "utf8");
}

function stripScriptAndStyleBodies(html) {
  return html
    .replace(/(<script\b[^>]*>)[\s\S]*?(<\/script>)/gi, "$1$2")
    .replace(/(<style\b[^>]*>)[\s\S]*?(<\/style>)/gi, "$1$2");
}

function stripHtmlText(html) {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(
      /<\/?(?:p|div|li|tr|td|th|h[1-6]|pre|code|br|hr|section|article|header|footer|nav|aside|ul|ol|blockquote|table|thead|tbody|dt|dd)[^>]*>/gi,
      " "
    )
    .replace(/<[^>]+>/g, "")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;|&#x22;|&#34;/gi, '"')
    .replace(/&#39;|&#x27;/gi, "'")
    .replace(/&#x3d;|&#61;/gi, "=")
    .replace(/\s+/g, " ");
}

describe("Astro Starlight documentation build", () => {
  before(() => {
    const pkgPath = path.join(docsDir, "package.json");
    if (!fs.existsSync(pkgPath)) {
      buildAttempted = false;
      buildError = "docs/package.json does not exist";
      return;
    }

    buildAttempted = true;
    const npmBin = process.platform === "win32" ? "npm.cmd" : "npm";
    try {
      execFileSync(npmBin, ["run", "build"], {
        cwd: docsDir,
        encoding: "utf8",
        stdio: "pipe",
        maxBuffer: 10 * 1024 * 1024,
      });
    } catch (err) {
      const stderr =
        err && typeof err === "object" && "stderr" in err
          ? String(err.stderr ?? "")
          : "";
      const stdout =
        err && typeof err === "object" && "stdout" in err
          ? String(err.stdout ?? "")
          : "";
      const msg = err instanceof Error ? err.message : String(err);
      buildError = `${msg}\n${stdout}\n${stderr}`.trim();
    }
  });

  it("AC1: scaffolds docs/ Starlight files and builds static output into docs/dist/", () => {
    for (const rel of [
      "package.json",
      "package-lock.json",
      "astro.config.mjs",
      "tsconfig.json",
      "src/content.config.ts",
      ".gitignore",
    ]) {
      assert.ok(
        fs.existsSync(path.join(docsDir, rel)),
        `Expected docs/${rel} to exist`
      );
    }

    const gitignore = fs.readFileSync(path.join(docsDir, ".gitignore"), "utf8");
    assert.match(gitignore, /^dist\/?$/m);
    assert.match(gitignore, /^\.astro\/?$/m);
    assert.match(gitignore, /^node_modules\/?$/m);

    const astroConfig = fs.readFileSync(
      path.join(docsDir, "astro.config.mjs"),
      "utf8"
    );
    assert.match(astroConfig, /site:\s*["']https:\/\/j1mc\.github\.io["']/);
    assert.match(astroConfig, /base:\s*["']\/skilling["']/);

    const indexHtml = readBuiltHtml("index.html");
    assert.match(indexHtml, /<title>.*Skilling/i);
    assert.ok(
      fs.existsSync(path.join(distDir, "404.html")),
      "Expected docs/dist/404.html to be generated"
    );
  });

  it("AC1: prefixes built HTML assets and links with /skilling/ and generates Pagefind search files", () => {
    const indexHtml = readBuiltHtml("index.html");
    assert.match(
      indexHtml,
      /(?:href|src)=["']\/skilling\/_astro\//,
      "Expected built assets to use /skilling/_astro/ base path"
    );
    assert.doesNotMatch(
      indexHtml,
      /(?:href|src)=["']\/_astro\//,
      "Built HTML must not reference unprefixed /_astro/ root paths"
    );

    const pagefindDir = path.join(distDir, "pagefind");
    assert.ok(
      fs.existsSync(pagefindDir),
      "Expected Pagefind search index directory at docs/dist/pagefind/"
    );
    const pagefindFiles = fs.readdirSync(pagefindDir);
    assert.ok(
      pagefindFiles.includes("pagefind.js") ||
        pagefindFiles.includes("pagefind-ui.js"),
      `Expected Pagefind bundle files in docs/dist/pagefind/, got: ${pagefindFiles.join(", ")}`
    );
  });

  it("AC2: keeps docs/models-and-providers.md intact and renders Starlight provider guide with Local and AWS cross-links", () => {
    const legacyDocPath = path.join(docsDir, "models-and-providers.md");
    assert.ok(
      fs.existsSync(legacyDocPath),
      "Expected legacy docs/models-and-providers.md to remain intact"
    );
    const legacyDoc = fs.readFileSync(legacyDocPath, "utf8");
    assert.ok(
      legacyDoc.split(/\r?\n/).length >= 100,
      "Expected docs/models-and-providers.md to remain complete (>= 100 lines)"
    );
    for (const sentinel of [
      "# Models, Providers & Credential Setup",
      "bedrock",
      "openrouter",
      "gemini",
      "anthropic",
      "openai_compatible",
      "us.amazon.ergo-1.0",
      "SSM_CACHE_TTL_MS=600000",
      "ALLOWED_BEDROCK_PREFIXES",
      "bedrockFoundationResources",
      "OPENAI_ALLOWED_HOSTS",
    ]) {
      assert.ok(
        legacyDoc.includes(sentinel),
        `Expected docs/models-and-providers.md to include ${sentinel}`
      );
    }

    assert.equal(
      fs.existsSync(path.join(docsDir, "src/content/models-and-providers.md")),
      false,
      "docs/models-and-providers.md must not be duplicated at docs/src/content/"
    );
    assert.equal(
      fs.existsSync(
        path.join(docsDir, "src/content/docs/models-and-providers.md")
      ),
      false,
      "docs/models-and-providers.md must not be duplicated at docs/src/content/docs/"
    );

    const html = readBuiltHtml("guides/models-and-providers/index.html");
    const text = stripHtmlText(html);
    for (const expected of [
      "bedrock",
      "openrouter",
      "gemini",
      "anthropic",
      "openai_compatible",
      "us.amazon.ergo-1.0",
      "skilling-socratic-v2",
      "skilling-synthesis-v2",
      "skilling-extraction-v3",
      "/skilling/prod/providers/openrouter/api-key",
      "http://localhost:11434/v1",
    ]) {
      assert.ok(
        text.includes(expected),
        `Expected built provider guide to mention "${expected}"`
      );
    }

    assert.match(
      html,
      /href=["']\/skilling\/deployment\/local\/["']/,
      "Expected provider guide HTML to link to /skilling/deployment/local/"
    );
    assert.match(
      html,
      /href=["']\/skilling\/deployment\/aws\/["']/,
      "Expected provider guide HTML to link to /skilling/deployment/aws/"
    );
  });

  it("AC3: builds Local Deployment guide with grounded runtime, env, Vite proxy, and snapshot backup details", () => {
    const html = readBuiltHtml("deployment/local/index.html");
    const text = stripHtmlText(html);

    for (const expected of [
      "22.14.0",
      ".env.example",
      "PORT=3001",
      "SKILLING_DB_PATH",
      "./data/skilling.db",
      "npm run dev",
      "scripts/dev.mjs",
      "vite.config.ts",
      "src/server/index.ts",
      "http://localhost:5173",
      "http://127.0.0.1:3001",
      "npm run build",
      "npm start",
      "npm run db:export",
      "npm run db:import-snapshot",
      "snapshotCli.ts",
      "http://localhost:11434/v1",
    ]) {
      assert.ok(
        text.includes(expected),
        `Expected built local deployment guide to mention "${expected}"`
      );
    }

    assert.match(
      html,
      /href=["']\/skilling\/guides\/models-and-providers\/["']/,
      "Expected local deployment guide to cross-link /skilling/guides/models-and-providers/"
    );
    assert.match(
      html,
      /href=["']\/skilling\/deployment\/aws\/["']/,
      "Expected local deployment guide to cross-link /skilling/deployment/aws/"
    );
  });

  it("AC4: builds AWS Deployment guide with CDK stacks, DSQL migration, Cognito SPA build, and GitHub OIDC setup", () => {
    const html = readBuiltHtml("deployment/aws/index.html");
    const text = stripHtmlText(html);

    for (const expected of [
      "SkillingStatefulStack",
      "SkillingAppStack",
      "infra/scripts/predeploy-check.sh",
      "cdk bootstrap",
      "cdk synth --strict",
      "cdk deploy",
      "npm run db:migrate:dsql",
      "migrateDsqlCli.ts",
      "DSQL_CLUSTER_ENDPOINT",
      "skilling_app",
      "skilling_backup",
      "VITE_AUTH_MODE=cognito",
      "VITE_COGNITO_DOMAIN",
      "AWS_DEPLOY_ROLE_ARN",
      "AWS_DIFF_ROLE_ARN",
      "ORIGIN_VERIFY_SECRET",
      "/api/health",
      "/api/overview",
      "SkillingBackupBucket",
    ]) {
      assert.ok(
        text.includes(expected),
        `Expected built AWS deployment guide to mention "${expected}"`
      );
    }

    assert.match(
      html,
      /href=["']\/skilling\/guides\/models-and-providers\/["']/,
      "Expected AWS deployment guide to cross-link /skilling/guides/models-and-providers/"
    );
    assert.match(
      html,
      /href=["']\/skilling\/reference\/architecture-and-operations\/["']/,
      "Expected AWS deployment guide to cross-link /skilling/reference/architecture-and-operations/"
    );
  });

  it("AC5: builds landing page, getting-started overview, architecture reference, and complete sidebar links", () => {
    const indexHtml = readBuiltHtml("index.html");
    assert.match(indexHtml, /href=["']\/skilling\/getting-started\/overview\/["']/);
    assert.match(indexHtml, /href=["']\/skilling\/deployment\/local\/["']/);
    assert.match(indexHtml, /href=["']\/skilling\/deployment\/aws\/["']/);
    assert.match(indexHtml, /href=["']\/skilling\/guides\/models-and-providers\/["']/);

    const overviewHtml = readBuiltHtml("getting-started/overview/index.html");
    const overviewText = stripHtmlText(overviewHtml);
    for (const expected of [
      "/learn",
      "/review",
      "/kb",
      "/settings",
      "show progress",
      "save state",
      "resume from:",
    ]) {
      assert.ok(
        overviewText.includes(expected),
        `Expected getting-started overview to mention "${expected}"`
      );
    }

    const referenceHtml = readBuiltHtml(
      "reference/architecture-and-operations/index.html"
    );
    const referenceText = stripHtmlText(referenceHtml);
    for (const expected of [
      "sqlite",
      "dsql",
      "SKILLING_AUTH_MODE",
      "x-origin-verify",
      "/api/health",
      "/api/health/ready",
      "skilling-nightly-backup",
      "SkillingBackupBucket",
      "/skilling/prod/runtime/circuit-open",
    ]) {
      assert.ok(
        referenceText.includes(expected),
        `Expected architecture & operations reference to mention "${expected}"`
      );
    }

    const expectedSidebarRoutes = [
      "/skilling/getting-started/overview/",
      "/skilling/deployment/local/",
      "/skilling/deployment/aws/",
      "/skilling/guides/models-and-providers/",
      "/skilling/reference/architecture-and-operations/",
    ];
    for (const route of expectedSidebarRoutes) {
      assert.ok(
        overviewHtml.includes(`href="${route}"`) ||
          overviewHtml.includes(`href='${route}'`),
        `Expected sidebar navigation to include ${route}`
      );
    }
  });

  it("AC1-AC5: rejects unprefixed root-relative href/src attributes and verifies every internal /skilling/ target across docs/dist/", () => {
    assert.equal(
      buildAttempted,
      true,
      "Expected docs Starlight build to run (missing docs/package.json)"
    );
    assert.equal(
      buildError,
      null,
      `Expected npm run build in docs/ to succeed: ${buildError}`
    );

    const htmlFiles = collectHtmlFiles(distDir);
    assert.ok(
      htmlFiles.length >= 6,
      `Expected at least 6 built HTML pages in docs/dist/, found ${htmlFiles.length}`
    );

    const unprefixedRootRelative = [];
    const brokenTargets = [];
    const rootRelAttrPattern = /(?:href|src)=["'](\/[^"']*)["']/g;

    for (const htmlFile of htmlFiles) {
      const content = stripScriptAndStyleBodies(
        fs.readFileSync(htmlFile, "utf8")
      );
      const relHtmlPath = path.relative(repoRoot, htmlFile);

      let match;
      while ((match = rootRelAttrPattern.exec(content)) !== null) {
        const rawTarget = match[1];
        if (!rawTarget || rawTarget.startsWith("//")) continue;

        if (rawTarget !== "/skilling" && !rawTarget.startsWith("/skilling/")) {
          unprefixedRootRelative.push(`${relHtmlPath} -> ${rawTarget}`);
          continue;
        }

        const cleanTarget = rawTarget.split("#")[0].split("?")[0];
        const relativeTarget = cleanTarget.replace(/^\/skilling\/?/, "");

        const candidates =
          relativeTarget === ""
            ? [path.join(distDir, "index.html")]
            : [
                path.join(distDir, relativeTarget),
                path.join(distDir, relativeTarget, "index.html"),
                path.join(distDir, `${relativeTarget.replace(/\/$/, "")}.html`),
              ];

        const exists = candidates.some(
          (candidate) =>
            fs.existsSync(candidate) && fs.statSync(candidate).isFile()
        );
        if (!exists) {
          brokenTargets.push(`${relHtmlPath} -> ${rawTarget}`);
        }
      }
    }

    assert.deepEqual(
      unprefixedRootRelative,
      [],
      `Found unprefixed root-relative href/src attributes missing /skilling/ base:\n${unprefixedRootRelative.join("\n")}`
    );
    assert.deepEqual(
      brokenTargets,
      [],
      `Found broken internal /skilling/ targets:\n${brokenTargets.join("\n")}`
    );
  });
});
