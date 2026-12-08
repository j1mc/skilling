import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");

function readRepoFile(relativePath: string): string {
  const fullPath = path.join(repoRoot, relativePath);
  expect(fs.existsSync(fullPath), `Expected ${relativePath} to exist`).toBe(
    true
  );
  return fs.readFileSync(fullPath, "utf8");
}

function assertMarkdownFrontmatter(
  content: string,
  relativePath: string
): string {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n/.exec(content);
  expect(
    match,
    `Expected ${relativePath} to start with YAML frontmatter`
  ).not.toBeNull();
  const frontmatter = match?.[1] ?? "";
  expect(frontmatter).toMatch(/^title:\s*\S+/m);
  expect(frontmatter).toMatch(/^description:\s*\S+/m);
  return frontmatter;
}

function extractTopLevelSection(yaml: string, sectionKey: string): string {
  const lines = yaml.split(/\r?\n/);
  const startIndex = lines.findIndex((line) =>
    new RegExp(`^${sectionKey}:(?:\\s|$)`).test(line)
  );
  expect(
    startIndex,
    `Expected top-level YAML section "${sectionKey}:"`
  ).toBeGreaterThanOrEqual(0);

  const collected: string[] = [lines[startIndex] ?? ""];
  for (let i = startIndex + 1; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    if (/^[A-Za-z0-9_-]+:/.test(line)) {
      break;
    }
    collected.push(line);
  }
  return collected.join("\n");
}

function extractIndentedSubBlock(
  yamlBlock: string,
  key: string,
  indentSpaces: number
): string {
  const lines = yamlBlock.split(/\r?\n/);
  const startRegex = new RegExp(`^ {${indentSpaces}}${key}:(?:\\s|$)`);
  const siblingRegex = new RegExp(`^ {0,${indentSpaces}}\\S`);
  const startIndex = lines.findIndex((line) => startRegex.test(line));
  expect(
    startIndex,
    `Expected YAML sub-block "${key}:" at indent ${indentSpaces}`
  ).toBeGreaterThanOrEqual(0);

  const collected: string[] = [lines[startIndex] ?? ""];
  for (let i = startIndex + 1; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    if (line.trim() === "" || /^\s*#/.test(line)) {
      collected.push(line);
      continue;
    }
    if (siblingRegex.test(line)) {
      break;
    }
    collected.push(line);
  }
  return collected.join("\n");
}

function extractWorkflowJobBlock(yaml: string, jobName: string): string {
  const jobsSection = extractTopLevelSection(yaml, "jobs");
  const lines = jobsSection.split(/\r?\n/);
  const startIndex = lines.findIndex((line) =>
    new RegExp(`^  ${jobName}:\\s*$`).test(line)
  );
  expect(
    startIndex,
    `Expected workflow job "${jobName}" under jobs:`
  ).toBeGreaterThanOrEqual(0);

  const collected: string[] = [lines[startIndex] ?? ""];
  for (let i = startIndex + 1; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    if (/^  [A-Za-z0-9_-]+:\s*$/.test(line)) {
      break;
    }
    collected.push(line);
  }
  return collected.join("\n");
}

function extractAllWorkflowJobs(
  yaml: string
): Array<{ name: string; block: string }> {
  const jobsSection = extractTopLevelSection(yaml, "jobs");
  const lines = jobsSection.split(/\r?\n/);
  const jobHeaders: Array<{ name: string; index: number }> = [];
  for (let i = 0; i < lines.length; i += 1) {
    const match = /^  ([A-Za-z0-9_-]+):\s*$/.exec(lines[i] ?? "");
    if (match?.[1]) {
      jobHeaders.push({ name: match[1], index: i });
    }
  }
  return jobHeaders.map((header, idx) => {
    const nextIndex = jobHeaders[idx + 1]?.index ?? lines.length;
    return {
      name: header.name,
      block: lines.slice(header.index, nextIndex).join("\n"),
    };
  });
}

describe("Astro Starlight documentation & GitHub Pages CI contract", () => {
  it("AC1: defines an isolated Astro Starlight project under docs/ configured for GitHub Pages /skilling", () => {
    const docsPkgRaw = readRepoFile("docs/package.json");
    const docsPkg = JSON.parse(docsPkgRaw) as {
      private?: unknown;
      type?: unknown;
      scripts?: Record<string, string>;
      dependencies?: Record<string, string>;
    };

    expect(docsPkg.private).toBe(true);
    expect(docsPkg.type).toBe("module");
    expect(docsPkg.scripts?.dev).toContain("astro");
    expect(docsPkg.scripts?.build).toContain("astro build");
    expect(docsPkg.scripts?.preview).toContain("astro preview");
    expect(docsPkg.scripts?.test).toContain("starlight-build.test.mjs");
    expect(docsPkg.dependencies?.astro).toBeTruthy();
    expect(docsPkg.dependencies?.["@astrojs/starlight"]).toBeTruthy();

    const lockRaw = readRepoFile("docs/package-lock.json");
    const lockJson = JSON.parse(lockRaw) as {
      lockfileVersion?: unknown;
      packages?: Record<
        string,
        {
          version?: unknown;
          dependencies?: Record<string, string>;
        }
      >;
    };
    expect(lockJson.lockfileVersion).toBe(3);
    expect(lockJson.packages?.[""]?.dependencies?.astro).toBe(
      docsPkg.dependencies?.astro
    );
    expect(
      lockJson.packages?.[""]?.dependencies?.["@astrojs/starlight"]
    ).toBe(docsPkg.dependencies?.["@astrojs/starlight"]);
    expect(lockJson.packages?.["node_modules/astro"]?.version).toBeTruthy();
    expect(
      lockJson.packages?.["node_modules/@astrojs/starlight"]?.version
    ).toBeTruthy();

    const tsconfigRaw = readRepoFile("docs/tsconfig.json");
    const tsconfig = JSON.parse(tsconfigRaw) as { extends?: unknown };
    expect(tsconfig.extends).toBe("astro/tsconfigs/strict");

    const contentConfig = readRepoFile("docs/src/content.config.ts");
    expect(contentConfig).toContain("defineCollection");
    expect(contentConfig).toContain("docsLoader");
    expect(contentConfig).toContain("docsSchema");

    const astroConfig = readRepoFile("docs/astro.config.mjs");
    expect(astroConfig).toMatch(/site:\s*["']https:\/\/j1mc\.github\.io["']/);
    expect(astroConfig).toMatch(/base:\s*["']\/skilling["']/);
    expect(astroConfig).toContain("starlight(");
    expect(astroConfig).toContain("sidebar:");
    expect(astroConfig).toContain("getting-started/overview");
    expect(astroConfig).toContain("deployment/local");
    expect(astroConfig).toContain("deployment/aws");
    expect(astroConfig).toContain("guides/models-and-providers");
    expect(astroConfig).toContain("reference/architecture-and-operations");

    const docsGitignore = readRepoFile("docs/.gitignore");
    expect(docsGitignore).toMatch(/^dist\/?$/m);
    expect(docsGitignore).toMatch(/^\.astro\/?$/m);
    expect(docsGitignore).toMatch(/^node_modules\/?$/m);
  });

  it("AC2: preserves docs/models-and-providers.md and integrates provider setup into Starlight with deployment cross-links", () => {
    const readme = readRepoFile("README.md");
    expect(readme).toContain("(docs/models-and-providers.md)");

    const legacyProvidersDoc = readRepoFile("docs/models-and-providers.md");
    expect(legacyProvidersDoc.split(/\r?\n/).length).toBeGreaterThanOrEqual(
      100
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
      expect(legacyProvidersDoc).toContain(sentinel);
    }

    expect(
      fs.existsSync(
        path.join(repoRoot, "docs/src/content/models-and-providers.md")
      )
    ).toBe(false);
    expect(
      fs.existsSync(
        path.join(repoRoot, "docs/src/content/docs/models-and-providers.md")
      )
    ).toBe(false);

    const starlightProvidersDoc = readRepoFile(
      "docs/src/content/docs/guides/models-and-providers.md"
    );
    assertMarkdownFrontmatter(
      starlightProvidersDoc,
      "docs/src/content/docs/guides/models-and-providers.md"
    );

    for (const token of [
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
      "/skilling/prod/providers/gemini/api-key",
      "/skilling/prod/providers/anthropic/api-key",
      "/skilling/prod/providers/openai/api-key",
      "src/server/settings/urlAllowlist.ts",
      "src/server/flashcards/extractionQuality.ts",
      "http://localhost:11434/v1",
      "/skilling/deployment/local/",
      "/skilling/deployment/aws/",
    ]) {
      expect(starlightProvidersDoc).toContain(token);
    }
  });

  it("AC3: documents local deployment setup, proxy, runtime, and snapshot CLI in docs/src/content/docs/deployment/local.md", () => {
    const localDoc = readRepoFile(
      "docs/src/content/docs/deployment/local.md"
    );
    assertMarkdownFrontmatter(
      localDoc,
      "docs/src/content/docs/deployment/local.md"
    );

    for (const token of [
      "22.14.0",
      ".env.example",
      "PORT=3001",
      "SKILLING_DB_PATH",
      "./data/skilling.db",
      "LLM_PROVIDER",
      "LLM_MODEL",
      "OPENAI_BASE_URL",
      "npm run dev",
      "npm run dev:server",
      "npm run dev:client",
      "scripts/dev.mjs",
      "vite.config.ts",
      "src/server/index.ts",
      "http://localhost:5173",
      "http://127.0.0.1:3001",
      "npm run build",
      "npm start",
      "npm test",
      "npm run typecheck",
      "npm run doctor",
      "npm run db:export",
      "npm run db:import-snapshot",
      "src/server/db/snapshotCli.ts",
      "http://localhost:11434/v1",
    ]) {
      expect(localDoc).toContain(token);
    }
  });

  it("AC4: documents AWS serverless deployment, CDK stacks, DSQL migrations, and CI/CD variables in docs/src/content/docs/deployment/aws.md", () => {
    const awsDoc = readRepoFile("docs/src/content/docs/deployment/aws.md");
    assertMarkdownFrontmatter(
      awsDoc,
      "docs/src/content/docs/deployment/aws.md"
    );

    for (const token of [
      "SkillingStatefulStack",
      "SkillingAppStack",
      "infra/scripts/predeploy-check.sh",
      "cdk bootstrap",
      "cdk synth --strict",
      "cdk deploy",
      "npm run db:migrate:dsql",
      "src/server/db/migrateDsqlCli.ts",
      "DSQL_CLUSTER_ENDPOINT",
      "skilling_app",
      "skilling_backup",
      "skilling:region",
      "skilling:alertEmail",
      "skilling:githubRepository",
      "skilling:customDomain",
      "skilling:hostedZoneId",
      "skilling:allowedCognitoSub",
      "skilling:reservedConcurrency",
      "VITE_AUTH_MODE=cognito",
      "VITE_COGNITO_DOMAIN",
      "VITE_COGNITO_CLIENT_ID",
      "AWS_DEPLOY_ROLE_ARN",
      "AWS_DIFF_ROLE_ARN",
      "ORIGIN_VERIFY_SECRET",
      "aws s3 sync",
      "aws cloudfront create-invalidation",
      "/api/health",
      "/api/overview",
      "SkillingBackupBucket",
      "/skilling/prod/runtime/circuit-open",
    ]) {
      expect(awsDoc).toContain(token);
    }
  });

  it("AC5: provides Starlight landing page, getting-started overview, and architecture/operations reference", () => {
    const indexMdx = readRepoFile("docs/src/content/docs/index.mdx");
    assertMarkdownFrontmatter(indexMdx, "docs/src/content/docs/index.mdx");
    expect(indexMdx).toContain("template: splash");
    expect(indexMdx).toContain("hero:");
    expect(indexMdx).toContain("/skilling/getting-started/overview/");
    expect(indexMdx).toContain("/skilling/deployment/local/");
    expect(indexMdx).toContain("/skilling/deployment/aws/");

    const overviewDoc = readRepoFile(
      "docs/src/content/docs/getting-started/overview.md"
    );
    assertMarkdownFrontmatter(
      overviewDoc,
      "docs/src/content/docs/getting-started/overview.md"
    );
    for (const token of [
      "/learn",
      "/review",
      "/kb",
      "/settings",
      "show progress",
      "harder",
      "easier",
      "just tell me",
      "save state",
      "resume from:",
    ]) {
      expect(overviewDoc).toContain(token);
    }

    const referenceDoc = readRepoFile(
      "docs/src/content/docs/reference/architecture-and-operations.md"
    );
    assertMarkdownFrontmatter(
      referenceDoc,
      "docs/src/content/docs/reference/architecture-and-operations.md"
    );
    for (const token of [
      "sqlite",
      "dsql",
      "SKILLING_AUTH_MODE",
      "x-origin-verify",
      "/api/health",
      "/api/health?deep=1",
      "/api/health/ready",
      "skilling-nightly-backup",
      "SkillingBackupBucket",
      "/skilling/prod/runtime/circuit-open",
    ]) {
      expect(referenceDoc).toContain(token);
    }
  });

  it("AC6: configures .github/workflows/docs.yml for GitHub Pages builds and deployments on docs changes", () => {
    const docsWorkflow = readRepoFile(".github/workflows/docs.yml");

    const onSection = extractTopLevelSection(docsWorkflow, "on");
    expect(onSection).not.toMatch(/^\s+pull_request(?:_target)?:/m);
    expect(onSection).not.toMatch(/^\s+schedule:/m);
    expect(onSection).toMatch(/^\s+workflow_dispatch:/m);

    const pushBlock = extractIndentedSubBlock(onSection, "push", 2);
    const pushBranchesBlock = extractIndentedSubBlock(pushBlock, "branches", 4);
    expect(pushBranchesBlock).toMatch(/(?:\[\s*main\s*\]|-\s*["']?main["']?)/);
    const pushPathsBlock = extractIndentedSubBlock(pushBlock, "paths", 4);
    expect(pushPathsBlock).toContain("docs/**");
    expect(pushPathsBlock).toContain(".github/workflows/docs.yml");

    const permissionsSection = extractTopLevelSection(
      docsWorkflow,
      "permissions"
    );
    expect(permissionsSection).toMatch(/contents:\s*read/);
    expect(permissionsSection).toMatch(/pages:\s*write/);
    expect(permissionsSection).toMatch(/id-token:\s*write/);

    const concurrencySection = extractTopLevelSection(
      docsWorkflow,
      "concurrency"
    );
    expect(concurrencySection).toMatch(/group:\s*["']?pages["']?/);
    expect(concurrencySection).toMatch(/cancel-in-progress:/);

    const jobs = extractAllWorkflowJobs(docsWorkflow);
    const buildJob = jobs.find((job) =>
      /uses:\s*actions\/upload-pages-artifact@v\d+/.test(job.block)
    );
    const deployJob = jobs.find((job) =>
      /uses:\s*actions\/deploy-pages@v\d+/.test(job.block)
    );

    expect(
      buildJob,
      "Expected a build job containing actions/upload-pages-artifact"
    ).toBeDefined();
    expect(
      deployJob,
      "Expected a deploy job containing actions/deploy-pages"
    ).toBeDefined();

    const buildBlock = buildJob?.block ?? "";
    expect(buildBlock).toMatch(/uses:\s*actions\/checkout@v\d+/);
    expect(buildBlock).toMatch(/uses:\s*actions\/setup-node@v\d+/);
    expect(buildBlock).toMatch(/node-version:\s*["']?26["']?/);
    expect(buildBlock).toMatch(/cache:\s*["']?npm["']?/);
    expect(buildBlock).toMatch(
      /cache-dependency-path:\s*["']?docs\/package-lock\.json["']?/
    );
    const ciIndex = buildBlock.indexOf("npm --prefix docs ci");
    const testIndex = buildBlock.indexOf("npm --prefix docs test");
    const buildIndex = buildBlock.indexOf("npm --prefix docs run build");
    expect(ciIndex).toBeGreaterThan(-1);
    expect(testIndex).toBeGreaterThan(ciIndex);
    expect(buildIndex).toBeGreaterThan(testIndex);
    expect(buildBlock).toMatch(/uses:\s*actions\/configure-pages@v\d+/);
    expect(buildBlock).toMatch(/uses:\s*actions\/upload-pages-artifact@v\d+/);
    expect(buildBlock).toMatch(/path:\s*["']?docs\/dist["']?\b/);

    const deployBlock = deployJob?.block ?? "";
    expect(deployBlock).toMatch(
      new RegExp(`needs:\\s*["']?${buildJob?.name}["']?`)
    );
    expect(deployBlock).toMatch(
      /(?:environment:\s*["']?github-pages["']?|name:\s*["']?github-pages["']?)/
    );
    expect(deployBlock).toMatch(/uses:\s*actions\/deploy-pages@v\d+/);
  });

  it("AC7: adds docs-build-and-test to .github/workflows/ci.yml and preserves isolated root/deploy CI", () => {
    const ciWorkflow = readRepoFile(".github/workflows/ci.yml");

    const appGateJob = extractWorkflowJobBlock(ciWorkflow, "app-and-astryx-gate");
    expect(appGateJob).toContain("npm ci");
    expect(appGateJob).toContain("npm run typecheck");
    expect(appGateJob).toContain("npm test");
    expect(appGateJob).toContain("npm run build");
    expect(appGateJob).toContain("npm run doctor");
    expect(appGateJob).toContain("npx --no-install astryx doctor --built src/client");

    extractWorkflowJobBlock(ciWorkflow, "infra-synth-and-diff");

    const docsJob = extractWorkflowJobBlock(ciWorkflow, "docs-build-and-test");
    expect(docsJob).toMatch(/uses:\s*actions\/checkout@v\d+/);
    expect(docsJob).toMatch(/uses:\s*actions\/setup-node@v\d+/);
    expect(docsJob).toMatch(/node-version:\s*["']?26["']?/);
    expect(docsJob).toMatch(/cache:\s*["']?npm["']?/);
    expect(docsJob).toMatch(
      /cache-dependency-path:\s*["']?docs\/package-lock\.json["']?/
    );
    const docsCiIdx = docsJob.indexOf("npm --prefix docs ci");
    const docsTestIdx = docsJob.indexOf("npm --prefix docs test");
    const docsBuildIdx = docsJob.indexOf("npm --prefix docs run build");
    expect(docsCiIdx).toBeGreaterThan(-1);
    expect(docsTestIdx).toBeGreaterThan(docsCiIdx);
    expect(docsBuildIdx).toBeGreaterThan(docsTestIdx);

    const deployWorkflow = readRepoFile(".github/workflows/deploy.yml");
    const deployJob = extractWorkflowJobBlock(deployWorkflow, "deploy");
    expect(deployJob).toContain("npm ci");
    expect(deployJob).toContain("npm --prefix infra ci");
    expect(deployJob).toContain("npm test");
    expect(deployJob).toContain("cdk deploy");
    expect(deployJob).toContain("npm run db:migrate:dsql");

    const rootPkg = JSON.parse(readRepoFile("package.json")) as {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    };
    expect(rootPkg.dependencies?.astro).toBeUndefined();
    expect(rootPkg.dependencies?.["@astrojs/starlight"]).toBeUndefined();
    expect(rootPkg.devDependencies?.astro).toBeUndefined();
    expect(rootPkg.devDependencies?.["@astrojs/starlight"]).toBeUndefined();

    const rootTsconfig = JSON.parse(readRepoFile("tsconfig.json")) as {
      include?: unknown;
    };
    expect(Array.isArray(rootTsconfig.include)).toBe(true);
    const includeEntries = (rootTsconfig.include as unknown[]).map((item) =>
      String(item)
    );
    expect(
      includeEntries.some(
        (entry) => entry === "docs" || entry.startsWith("docs/")
      )
    ).toBe(false);

    const vitestConfig = readRepoFile("vitest.config.ts");
    expect(vitestConfig).toContain('include: ["tests/**/*.test.ts"]');
  });
});
