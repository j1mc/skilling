/**
 * One-command AWS deployment: `npm run deploy:aws -- --email you@example.com`.
 *
 * Mirrors the steps in .github/workflows/deploy.yml for a deploy from your own
 * machine. Settings are saved to deploy.aws.json (git-ignored) so a later run
 * passes the same CDK context again.
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline/promises";
import { fileURLToPath, pathToFileURL } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CONFIG_FILE = "deploy.aws.json";
const STATEFUL = "SkillingStatefulStack";
const APP = "SkillingAppStack";
const DEFAULT_MODEL = "us.amazon.ergo-1.0";
const SUB_CLAIM = "token.actions.githubusercontent.com:sub";

/** Keys accepted in deploy.aws.json that become `-c skilling:<key>=<value>`. */
const CONTEXT_KEYS = [
  "region",
  "alertEmail",
  "githubRepository",
  "githubRepositoryOwnerId",
  "githubRepositoryId",
  "createGithubOidcProvider",
  "customDomain",
  "hostedZoneId",
  "allowedCognitoSub",
  "reservedConcurrency",
  "originVerifySecret",
  "openaiAllowedHosts",
  "enableWaf",
  "enableKmsCmk",
  "enableAwsBackup",
  "enableAccessLogs",
  "enableBudgetKillSwitch",
  "enableAnomalyDetection",
  "allowLocalhostAuthCallback",
  "monthlyBudgetUsd",
  "bedrockBudgetUsd",
  "bedrockSocraticModel",
  "bedrockSynthesisModel",
  "bedrockExtractionModel",
] as const;

/** Keys used by this script only. */
const SCRIPT_KEYS = ["userEmail"] as const;

export type Settings = Partial<
  Record<
    (typeof CONTEXT_KEYS)[number] | (typeof SCRIPT_KEYS)[number],
    string | number | boolean
  >
>;

export interface Options {
  email?: string;
  region?: string;
  check: boolean;
  yes: boolean;
  allowRemoval: boolean;
  help: boolean;
}

export interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
}

export interface Deps {
  run(
    command: string,
    args: string[],
    options: { capture: boolean; env: NodeJS.ProcessEnv; cwd: string }
  ): Promise<RunResult>;
  confirm(question: string): Promise<boolean>;
  log(message: string): void;
  httpStatus(url: string): Promise<number>;
  sleep(ms: number): Promise<void>;
  exists(relativePath: string): boolean;
  readConfig(): string | null;
  writeConfig(contents: string): void;
}

export const USAGE = `Usage: npm run deploy:aws -- [options]

  --email <address>  Alert email, and your sign-in address (needed on first run)
  --region <region>  AWS region (default: us-east-1)
  --check            Run the checks only; change nothing
  --yes              Do not ask for confirmation
  --allow-removal    Allow a deploy that removes a setting from the live stacks
  --help             Show this message

Settings are saved in ${CONFIG_FILE}. You can add any skilling:* CDK context
key there without its "skilling:" prefix, for example "allowedCognitoSub".`;

export function parseArgs(argv: string[]): Options {
  const options: Options = {
    check: false,
    yes: false,
    allowRemoval: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const value = () => {
      const next = argv[(i += 1)];
      if (!next || next.startsWith("--")) {
        throw new Error(`${arg} needs a value.`);
      }
      return next;
    };
    if (arg === "--email") options.email = value();
    else if (arg === "--region") options.region = value();
    else if (arg === "--check") options.check = true;
    else if (arg === "--yes") options.yes = true;
    else if (arg === "--allow-removal") options.allowRemoval = true;
    else if (arg === "--help" || arg === "-h") options.help = true;
    else throw new Error(`Unknown option "${arg}".\n\n${USAGE}`);
  }
  return options;
}

export function resolveSettings(raw: string | null, options: Options): Settings {
  let saved: Record<string, unknown> = {};
  if (raw !== null) {
    try {
      saved = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      throw new Error(`${CONFIG_FILE} is not valid JSON.`);
    }
  }
  const known: readonly string[] = [...CONTEXT_KEYS, ...SCRIPT_KEYS];
  const unknown = Object.keys(saved).filter((key) => !known.includes(key));
  if (unknown.length > 0) {
    throw new Error(`Unknown keys in ${CONFIG_FILE}: ${unknown.join(", ")}`);
  }

  const settings = { ...saved } as Settings;
  if (options.email) settings.alertEmail = options.email;
  if (options.region) settings.region = options.region;
  settings.region ??= "us-east-1";

  const email = String(settings.alertEmail ?? "");
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || /@example\./i.test(email)) {
    throw new Error(
      "A real alert email is required, or you would miss cost alerts. " +
        "Run: npm run deploy:aws -- --email you@yourdomain.com"
    );
  }
  return settings;
}

export function contextArgs(
  settings: Settings,
  cloudfront?: { domain: string; distributionId: string }
): string[] {
  const pairs: Array<[string, unknown]> = CONTEXT_KEYS.map((key) => [
    key,
    settings[key],
  ]);
  if (cloudfront) {
    pairs.push(["cloudfrontDomain", cloudfront.domain]);
    pairs.push(["cloudfrontDistributionId", cloudfront.distributionId]);
  }
  return pairs.flatMap(([key, value]) =>
    value === undefined || value === null || value === ""
      ? []
      : ["-c", `skilling:${key}=${String(value)}`]
  );
}

export function redact(text: string): string {
  return text.replace(/(skilling:originVerifySecret=)\S+/g, "$1***");
}

interface StackResource {
  Type: string;
  Properties?: Record<string, unknown>;
}

interface LiveStack {
  outputs: Record<string, string>;
  /** Resources of the deployed template, by logical ID. */
  resources: Record<string, StackResource>;
}

function createSession(deps: Deps, region: string) {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    AWS_REGION: region,
    AWS_PAGER: "",
  };

  const capture = (command: string, args: string[]) =>
    deps.run(command, args, { capture: true, env, cwd: REPO_ROOT });

  async function json<T>(args: string[]): Promise<T> {
    const result = await capture("aws", [...args, "--output", "json"]);
    if (result.code !== 0) {
      throw new Error(`aws ${args.join(" ")} failed:\n${result.stderr.trim()}`);
    }
    return JSON.parse(result.stdout || "null") as T;
  }

  /** Runs a command with its output shown, and stops the deploy if it fails. */
  async function step(
    command: string,
    args: string[],
    extra: { env?: NodeJS.ProcessEnv; cwd?: string } = {}
  ): Promise<void> {
    deps.log(`\n$ ${redact([command, ...args].join(" "))}`);
    const result = await deps.run(command, args, {
      capture: false,
      env: { ...env, ...extra.env },
      cwd: extra.cwd ?? REPO_ROOT,
    });
    if (result.code !== 0) {
      throw new Error(`"${command} ${args[0]}" failed. See the output above.`);
    }
  }

  const cdk = (args: string[]) =>
    step("npx", ["--no-install", "cdk", ...args], {
      cwd: path.join(REPO_ROOT, "infra"),
    });

  /** Returns null when the stack does not exist yet. */
  async function readStack(name: string): Promise<LiveStack | null> {
    const result = await capture("aws", [
      "cloudformation",
      "describe-stacks",
      "--stack-name",
      name,
      "--output",
      "json",
    ]);
    if (result.code !== 0) {
      if (result.stderr.includes("does not exist")) return null;
      throw new Error(`Could not read ${name}:\n${result.stderr.trim()}`);
    }
    const described = JSON.parse(result.stdout) as {
      Stacks: Array<{
        Outputs?: Array<{ OutputKey: string; OutputValue: string }>;
      }>;
    };
    const template = await json<
      string | { Resources?: Record<string, StackResource> }
    >([
      "cloudformation",
      "get-template",
      "--stack-name",
      name,
      "--query",
      "TemplateBody",
    ]);
    const body =
      typeof template === "string"
        ? (JSON.parse(template) as { Resources?: Record<string, StackResource> })
        : template;
    return {
      outputs: Object.fromEntries(
        (described.Stacks[0]?.Outputs ?? []).map((o) => [
          o.OutputKey,
          o.OutputValue,
        ])
      ),
      resources: body.Resources ?? {},
    };
  }

  return { env, capture, json, step, cdk, readStack };
}

type Session = ReturnType<typeof createSession>;

async function preflight(
  session: Session,
  deps: Deps,
  settings: Settings
): Promise<{ account: string; needsBootstrap: boolean }> {
  const identity = await session.capture("aws", [
    "sts",
    "get-caller-identity",
    "--output",
    "json",
  ]);
  if (identity.code !== 0) {
    throw new Error(
      "Could not use your AWS credentials. Install AWS CLI v2, then run " +
        `'aws login'.\n${identity.stderr.trim()}`
    );
  }
  const account = (JSON.parse(identity.stdout) as { Account: string }).Account;
  deps.log(`OK    AWS account ${account}, region ${settings.region}`);

  const profiles = await session.json<string[]>([
    "bedrock",
    "list-inference-profiles",
    "--query",
    "inferenceProfileSummaries[].inferenceProfileId",
  ]);
  const models = new Set(
    [
      settings.bedrockSocraticModel,
      settings.bedrockSynthesisModel,
      settings.bedrockExtractionModel,
    ].map((model) => String(model ?? DEFAULT_MODEL))
  );
  const missing = [...models].filter((model) => !profiles.includes(model));
  if (missing.length > 0) {
    throw new Error(
      `Bedrock inference profile(s) not available in ${settings.region}: ` +
        `${missing.join(", ")}`
    );
  }
  deps.log(`OK    Bedrock models ${[...models].join(", ")}`);

  if (settings.reservedConcurrency !== undefined) {
    const quota = await session.json<number>([
      "service-quotas",
      "get-service-quota",
      "--service-code",
      "lambda",
      "--quota-code",
      "L-B99A9384",
      "--query",
      "Quota.Value",
    ]);
    if (quota <= 100) {
      throw new Error(
        `reservedConcurrency needs a Lambda concurrency quota above 100 ` +
          `(yours is ${quota}). Remove it or request an increase.`
      );
    }
  }

  const bootstrap = await session.capture("aws", [
    "ssm",
    "get-parameter",
    "--name",
    "/cdk-bootstrap/hnb659fds/version",
  ]);
  const needsBootstrap = bootstrap.code !== 0;
  if (needsBootstrap && !bootstrap.stderr.includes("ParameterNotFound")) {
    throw new Error(
      `Could not check CDK bootstrap:\n${bootstrap.stderr.trim()}`
    );
  }
  deps.log(
    needsBootstrap
      ? "TODO  CDK is not bootstrapped here; the deploy will do it"
      : "OK    CDK bootstrap"
  );
  return { account, needsBootstrap };
}

/**
 * Lists settings that the live stacks have and this run would remove, because
 * CDK only knows about the context it is given. Reads the deployed templates,
 * which needs CloudFormation access only.
 */
function findRemovals(
  settings: Settings,
  stateful: LiveStack | null,
  app: LiveStack | null
): string[] {
  const problems: string[] = [];
  const resources = Object.entries({
    ...stateful?.resources,
    ...app?.resources,
  });
  const has = (type: string) => resources.some(([, r]) => r.Type === type);
  const off = (key: keyof Settings) => String(settings[key]) !== "true";
  const missing = (key: keyof Settings, live: string) =>
    problems.push(`${live}. Add "${key}" to ${CONFIG_FILE}.`);

  if (has("AWS::WAFv2::WebACL") && off("enableWaf")) {
    missing("enableWaf", "WAF is enabled");
  }
  if (has("AWS::KMS::Key") && off("enableKmsCmk")) {
    missing("enableKmsCmk", "A customer-managed KMS key is in use");
  }
  if (has("AWS::Backup::BackupPlan") && off("enableAwsBackup")) {
    missing("enableAwsBackup", "AWS Backup is enabled");
  }
  if (
    resources.some(([id]) => id.startsWith("SkillingAccessLogsBucket")) &&
    off("enableAccessLogs")
  ) {
    missing("enableAccessLogs", "Access logging is enabled");
  }
  if (
    has("Custom::AWSCDKOpenIdConnectProvider") &&
    off("createGithubOidcProvider")
  ) {
    missing(
      "createGithubOidcProvider",
      "The stack owns the GitHub OIDC provider"
    );
  }

  if (!app) return problems;

  const host = app.outputs.AppUrl ? new URL(app.outputs.AppUrl).host : "";
  if (host && !host.endsWith(".cloudfront.net") && !settings.customDomain) {
    missing("customDomain", `The app is served from ${host} (with hostedZoneId)`);
  }

  const api = resources.find(
    ([id, r]) =>
      r.Type === "AWS::Lambda::Function" && id.startsWith("SkillingApiLambda")
  )?.[1].Properties as
    | {
        Environment?: { Variables?: Record<string, unknown> };
        ReservedConcurrentExecutions?: number;
      }
    | undefined;
  const vars = api?.Environment?.Variables ?? {};
  if (vars.ALLOWED_COGNITO_SUB && !settings.allowedCognitoSub) {
    missing(
      "allowedCognitoSub",
      `Sign-in is restricted to sub ${String(vars.ALLOWED_COGNITO_SUB)}`
    );
  }
  if (vars.ORIGIN_VERIFY_SECRET && !settings.originVerifySecret) {
    missing(
      "originVerifySecret",
      "An origin secret is set (ORIGIN_VERIFY_SECRET on the API Lambda)"
    );
  }
  if (vars.OPENAI_ALLOWED_HOSTS && !settings.openaiAllowedHosts) {
    missing(
      "openaiAllowedHosts",
      `Extra hosts are allowed: ${String(vars.OPENAI_ALLOWED_HOSTS)}`
    );
  }
  const reserved = api?.ReservedConcurrentExecutions;
  if (reserved !== undefined && settings.reservedConcurrency === undefined) {
    missing("reservedConcurrency", `Concurrency is capped at ${reserved}`);
  }

  if (app.outputs.GitHubDeployRoleArn) {
    if (!settings.githubRepository) {
      missing("githubRepository", "GitHub Actions deploy roles exist");
    } else {
      const role = resources.find(
        ([, r]) => r.Properties?.RoleName === "SkillingGitHubDeployRole"
      )?.[1].Properties as
        | {
            AssumeRolePolicyDocument?: {
              Statement?: Array<{
                Condition?: { StringEquals?: Record<string, string> };
              }>;
            };
          }
        | undefined;
      const live =
        role?.AssumeRolePolicyDocument?.Statement?.[0]?.Condition
          ?.StringEquals?.[SUB_CLAIM];
      const [owner, repo] = String(settings.githubRepository).split("/");
      const { githubRepositoryOwnerId: ownerId, githubRepositoryId: repoId } =
        settings;
      const subject =
        ownerId && repoId
          ? `${owner}@${ownerId}/${repo}@${repoId}`
          : `${owner}/${repo}`;
      const next = `repo:${subject}:environment:production`;
      if (live !== next) {
        problems.push(
          `GitHub Actions trusts "${live}", but these settings give "${next}". ` +
            `Fix githubRepository, githubRepositoryOwnerId and githubRepositoryId.`
        );
      }
    }
  }
  return problems;
}

async function createFirstUser(
  session: Session,
  deps: Deps,
  userPoolId: string,
  email: string
): Promise<void> {
  const pool = ["--user-pool-id", userPoolId];
  const users = await session.json<{ Users: unknown[] }>([
    "cognito-idp",
    "list-users",
    ...pool,
    "--limit",
    "1",
  ]);
  if (users.Users.length > 0) return;
  await session.step("aws", [
    "cognito-idp",
    "admin-create-user",
    ...pool,
    "--username",
    email,
    "--user-attributes",
    `Name=email,Value=${email}`,
    "Name=email_verified,Value=true",
    "--desired-delivery-mediums",
    "EMAIL",
  ]);
  deps.log(`A temporary password was emailed to ${email}.`);
}

async function smokeCheck(
  deps: Deps,
  appUrl: string,
  functionUrl: string
): Promise<void> {
  const checks: Array<[string, number]> = [
    [`${appUrl}/api/health`, 200],
    [`${appUrl}/api/overview`, 401],
    [`${functionUrl.replace(/\/+$/, "")}/api/health`, 403],
  ];
  for (const [url, expected] of checks) {
    let status = 0;
    // A new CloudFront distribution can take a few minutes to answer.
    for (let attempt = 1; attempt <= 12; attempt += 1) {
      status = await deps.httpStatus(url);
      if (status === expected) break;
      if (attempt < 12) await deps.sleep(10_000);
    }
    if (status !== expected) {
      throw new Error(
        `Deployed, but ${url} returned ${status} instead of ${expected}.`
      );
    }
    deps.log(`OK    ${url} returns ${status}`);
  }
}

export async function deploy(options: Options, deps: Deps): Promise<void> {
  const settings = resolveSettings(deps.readConfig(), options);
  const session = createSession(deps, String(settings.region));

  deps.log("Checking prerequisites...");
  const { account, needsBootstrap } = await preflight(session, deps, settings);

  const stateful = await session.readStack(STATEFUL);
  const app = await session.readStack(APP);
  const removals = findRemovals(settings, stateful, app);
  if (removals.length > 0) {
    const list = removals.map((item) => `  - ${item}`).join("\n");
    if (!options.allowRemoval) {
      throw new Error(
        `This deploy would change or remove live settings:\n${list}\n` +
          "Add them, or pass --allow-removal if you mean to drop them."
      );
    }
    deps.log(`WARNING: changing or removing live settings:\n${list}`);
  }

  if (options.check) {
    deps.log("\nChecks passed. Nothing was changed.");
    return;
  }

  if (!deps.exists("infra/node_modules")) {
    await session.step("npm", ["--prefix", "infra", "ci"]);
  }
  await session.step("npm", ["run", "typecheck"]);

  const known =
    app?.outputs.CloudFrontDomainName && app.outputs.CloudFrontDistributionId
      ? {
          domain: app.outputs.CloudFrontDomainName,
          distributionId: app.outputs.CloudFrontDistributionId,
        }
      : undefined;
  const context = contextArgs(settings, known);
  const existing = Boolean(stateful || app);

  if (existing && !needsBootstrap) {
    deps.log("\nChanges to your live stacks:");
    await session.cdk([
      "diff",
      STATEFUL,
      APP,
      "--strict",
      "--no-change-set",
      ...context,
    ]);
  }
  const question = existing
    ? `Update the live Skilling stacks in account ${account}?`
    : `Create Skilling in account ${account}? This creates billable resources ` +
      "that are protected from deletion.";
  if (!options.yes && !(await deps.confirm(question))) {
    deps.log("Stopped. Nothing was deployed.");
    return;
  }

  // Saved before deploying, so a retry after a failure uses the same settings.
  deps.writeConfig(`${JSON.stringify(settings, null, 2)}\n`);

  if (needsBootstrap) {
    await session.cdk(["bootstrap", `aws://${account}/${settings.region}`]);
  }

  const deployFlags = ["--strict", "--require-approval", "never"];
  await session.cdk(["deploy", STATEFUL, APP, ...deployFlags, ...context]);

  const statefulNow = await session.readStack(STATEFUL);
  const appNow = await session.readStack(APP);
  const output = (stack: LiveStack | null, key: string): string => {
    const value = stack?.outputs[key];
    if (!value) throw new Error(`Stack output ${key} is missing.`);
    return value;
  };
  const distributionId = output(appNow, "CloudFrontDistributionId");

  if (!known) {
    // Cognito and the bucket policy could not know the CloudFront address yet.
    await session.cdk([
      "deploy",
      STATEFUL,
      ...deployFlags,
      ...contextArgs(settings, {
        domain: output(appNow, "CloudFrontDomainName"),
        distributionId,
      }),
    ]);
  }

  await session.step("npm", ["run", "db:migrate:dsql"], {
    env: {
      DSQL_CLUSTER_ENDPOINT: output(statefulNow, "DsqlClusterEndpoint"),
      SKILLING_API_ROLE_ARN: output(appNow, "SkillingApiRoleArn"),
      SKILLING_BACKUP_ROLE_ARN: output(appNow, "SkillingBackupRoleArn"),
    },
  });

  const appUrl = output(appNow, "AppUrl");
  await session.step("npm", ["run", "build"], {
    env: {
      VITE_AUTH_MODE: "cognito",
      VITE_COGNITO_DOMAIN: `https://${output(statefulNow, "CognitoAuthDomain")}`,
      VITE_COGNITO_CLIENT_ID: output(statefulNow, "CognitoClientId"),
      VITE_COGNITO_REDIRECT_URI: `${appUrl}/auth/callback`,
      VITE_COGNITO_LOGOUT_URI: `${appUrl}/`,
      VITE_COGNITO_SCOPES: "openid email",
      // Server secrets must never reach the browser bundle.
      VITE_ORIGIN_VERIFY_SECRET: "",
    },
  });
  await session.step("npm", ["run", "doctor"]);

  const bucket = output(statefulNow, "SpaBucketName");
  await session.step("aws", [
    "s3",
    "sync",
    "dist/assets/",
    `s3://${bucket}/assets/`,
    "--cache-control",
    "public, max-age=31536000, immutable",
  ]);
  await session.step("aws", [
    "s3",
    "cp",
    "dist/index.html",
    `s3://${bucket}/index.html`,
    "--cache-control",
    "no-cache, no-store, must-revalidate",
    "--content-type",
    "text/html; charset=utf-8",
  ]);
  await session.step("aws", [
    "cloudfront",
    "create-invalidation",
    "--distribution-id",
    distributionId,
    "--paths",
    "/index.html",
  ]);

  await createFirstUser(
    session,
    deps,
    output(statefulNow, "CognitoUserPoolId"),
    String(settings.userEmail ?? settings.alertEmail)
  );

  await smokeCheck(deps, appUrl, output(appNow, "ApiFunctionUrl"));

  deps.log(
    `\nSkilling is live at ${appUrl}\n` +
      `Settings were saved to ${CONFIG_FILE}; keep it for your next deploy.\n` +
      "Confirm the SNS subscription email to receive alarms."
  );
}

const nodeDeps: Deps = {
  run(command, args, { capture, env, cwd }) {
    return new Promise((resolve) => {
      const child = spawn(command, args, {
        cwd,
        env,
        stdio: capture ? ["ignore", "pipe", "pipe"] : "inherit",
      });
      let stdout = "";
      let stderr = "";
      child.stdout?.on("data", (chunk) => (stdout += chunk));
      child.stderr?.on("data", (chunk) => (stderr += chunk));
      child.on("error", (error) =>
        resolve({ code: 127, stdout, stderr: error.message })
      );
      child.on("close", (code) =>
        resolve({ code: code ?? 1, stdout, stderr })
      );
    });
  },
  async confirm(question) {
    if (!process.stdin.isTTY) {
      throw new Error("Not an interactive terminal. Pass --yes to deploy.");
    }
    const prompt = createInterface({
      input: process.stdin,
      output: process.stdout,
    });
    const answer = await prompt.question(`\n${question} Type "yes": `);
    prompt.close();
    return answer.trim().toLowerCase() === "yes";
  },
  log: (message) => console.log(message),
  async httpStatus(url) {
    try {
      return (await fetch(url, { signal: AbortSignal.timeout(20_000) })).status;
    } catch {
      return 0;
    }
  },
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  exists: (relativePath) => fs.existsSync(path.join(REPO_ROOT, relativePath)),
  readConfig() {
    const file = path.join(REPO_ROOT, CONFIG_FILE);
    return fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null;
  },
  writeConfig(contents) {
    // May hold originVerifySecret, so keep it readable by the owner only.
    fs.writeFileSync(path.join(REPO_ROOT, CONFIG_FILE), contents, {
      mode: 0o600,
    });
  },
};

if (
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  try {
    const options = parseArgs(process.argv.slice(2));
    if (options.help) console.log(USAGE);
    else await deploy(options, nodeDeps);
  } catch (error) {
    console.error(
      `\nERROR: ${redact(error instanceof Error ? error.message : String(error))}`
    );
    process.exitCode = 1;
  }
}
