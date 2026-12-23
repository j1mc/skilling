import { describe, expect, it } from "vitest";
import {
  deploy,
  parseArgs,
  redact,
  resolveSettings,
  type Deps,
} from "../scripts/deploy-aws.js";

const STATEFUL_OUTPUTS = {
  DsqlClusterEndpoint: "db.example",
  CognitoAuthDomain: "auth.example",
  CognitoClientId: "client",
  CognitoUserPoolId: "pool",
  SpaBucketName: "bucket",
};
const APP_OUTPUTS = {
  CloudFrontDomainName: "d1.cloudfront.net",
  CloudFrontDistributionId: "DIST",
  AppUrl: "https://d1.cloudfront.net",
  ApiFunctionUrl: "https://fn.example/",
  SkillingApiRoleArn: "arn:api",
  SkillingBackupRoleArn: "arn:backup",
};

interface FakeOptions {
  deployed?: boolean;
  lambdaEnv?: Record<string, string>;
  concurrency?: string;
  githubSub?: string;
  config?: Record<string, unknown>;
  confirm?: boolean;
  expired?: boolean;
}

function fake(options: FakeOptions = {}) {
  const commands: string[] = [];
  const logs: string[] = [];
  const builds: NodeJS.ProcessEnv[] = [];
  let saved: string | null = options.config
    ? JSON.stringify(options.config)
    : null;
  let deployed = options.deployed ?? false;

  const ok = (value: unknown = "") => ({
    code: 0,
    stdout: typeof value === "string" ? value : JSON.stringify(value),
    stderr: "",
  });
  const fail = (stderr: string) => ({ code: 254, stdout: "", stderr });

  const appResources = () => ({
    SkillingApiLambdaABC: {
      Type: "AWS::Lambda::Function",
      Properties: {
        Environment: { Variables: options.lambdaEnv ?? {} },
        ...(options.concurrency
          ? { ReservedConcurrentExecutions: Number(options.concurrency) }
          : {}),
      },
    },
    GitHubDeployRole: {
      Type: "AWS::IAM::Role",
      Properties: {
        RoleName: "SkillingGitHubDeployRole",
        AssumeRolePolicyDocument: {
          Statement: [
            {
              Condition: {
                StringEquals: {
                  "token.actions.githubusercontent.com:sub": options.githubSub,
                },
              },
            },
          ],
        },
      },
    },
  });

  const deps: Deps = {
    async run(command, args, { env }) {
      const line = [command, ...args].join(" ");
      commands.push(line);
      if (line === "npm run build") builds.push(env);
      if (line.includes("cdk deploy")) deployed = true;

      if (line.includes("get-caller-identity")) {
        return options.expired
          ? fail("Your session has expired.")
          : ok({ Account: "111" });
      }
      if (line.includes("list-inference-profiles")) {
        return ok(["us.amazon.ergo-1.0"]);
      }
      if (line.includes("describe-stacks")) {
        if (!deployed) return fail("Stack with id X does not exist");
        const outputs = line.includes("SkillingStatefulStack")
          ? STATEFUL_OUTPUTS
          : {
              ...APP_OUTPUTS,
              ...(options.githubSub ? { GitHubDeployRoleArn: "arn:gh" } : {}),
            };
        return ok({
          Stacks: [
            {
              Outputs: Object.entries(outputs).map(([k, v]) => ({
                OutputKey: k,
                OutputValue: v,
              })),
            },
          ],
        });
      }
      if (line.includes("get-template")) {
        return ok({
          Resources: line.includes("SkillingAppStack") ? appResources() : {},
        });
      }
      if (line.includes("list-users")) {
        return ok({ Users: options.deployed ? [{}] : [] });
      }
      return ok();
    },
    confirm: async () => options.confirm ?? true,
    log: (message) => logs.push(message),
    httpStatus: async (url) =>
      url.startsWith("https://fn.")
        ? 403
        : url.endsWith("/api/overview")
          ? 401
          : 200,
    sleep: async () => {},
    exists: () => true,
    readConfig: () => saved,
    writeConfig: (contents) => {
      saved = contents;
    },
  };

  const mutations = () =>
    commands.filter((c) =>
      /cdk (deploy|bootstrap)|db:migrate|s3 (sync|cp)|admin-create|invalidation/.test(
        c
      )
    );
  return { deps, commands, logs, builds, mutations, saved: () => saved };
}

const run = (argv: string[], f: ReturnType<typeof fake>) =>
  deploy(parseArgs(argv), f.deps);
const EMAIL = ["--email", "me@skilling.test"];

describe("npm run deploy:aws", () => {
  it("rejects a missing or placeholder alert email and unknown keys", () => {
    const options = parseArgs([]);
    expect(() => resolveSettings(null, options)).toThrow(/real alert email/);
    expect(() =>
      resolveSettings('{"alertEmail":"owner@example.com"}', options)
    ).toThrow(/real alert email/);
    expect(() => resolveSettings('{"alertEmial":"a@b.co"}', options)).toThrow(
      /Unknown keys/
    );
  });

  it("deploys a new account twice, migrates, publishes and creates a user", async () => {
    const f = fake();
    await run(EMAIL, f);

    const deploys = f.commands.filter((c) => c.includes("cdk deploy"));
    expect(deploys).toHaveLength(2);
    expect(deploys[0]).not.toContain("skilling:cloudfrontDomain");
    expect(deploys[1]).toContain(
      "skilling:cloudfrontDomain=d1.cloudfront.net"
    );
    expect(deploys[1]).not.toContain("SkillingAppStack");
    expect(f.mutations().map((c) => c.split(" ").slice(0, 3).join(" "))).toEqual(
      [
        "npx --no-install cdk",
        "npx --no-install cdk",
        "npm run db:migrate:dsql",
        "aws s3 sync",
        "aws s3 cp",
        "aws cloudfront create-invalidation",
        "aws cognito-idp admin-create-user",
      ]
    );
    expect(f.builds[0]?.VITE_COGNITO_REDIRECT_URI).toBe(
      "https://d1.cloudfront.net/auth/callback"
    );
    expect(f.builds[0]?.VITE_ORIGIN_VERIFY_SECRET).toBe("");
    expect(JSON.parse(f.saved() ?? "{}")).toEqual({
      alertEmail: "me@skilling.test",
      region: "us-east-1",
    });
  });

  it("refuses to drop live settings", async () => {
    const f = fake({
      deployed: true,
      lambdaEnv: { ALLOWED_COGNITO_SUB: "abc" },
      concurrency: "5",
      githubSub: "repo:me@1/skilling@2:environment:production",
    });
    await expect(run(EMAIL, f)).rejects.toThrow(
      /allowedCognitoSub[\s\S]*reservedConcurrency[\s\S]*githubRepository/
    );
    expect(f.mutations()).toEqual([]);
  });

  it("refuses to change the subject GitHub Actions is trusted as", async () => {
    const f = fake({
      deployed: true,
      githubSub: "repo:me@1/skilling@2:environment:production",
      config: {
        alertEmail: "me@skilling.test",
        githubRepository: "me/skilling",
      },
    });
    await expect(run([], f)).rejects.toThrow(/githubRepositoryOwnerId/);
    expect(f.mutations()).toEqual([]);
  });

  it("shows a diff and deploys once when updating", async () => {
    const f = fake({
      deployed: true,
      lambdaEnv: { ALLOWED_COGNITO_SUB: "abc" },
      config: { alertEmail: "me@skilling.test", allowedCognitoSub: "abc" },
    });
    await run([], f);

    expect(f.commands.some((c) => c.includes("cdk diff"))).toBe(true);
    const deploys = f.commands.filter((c) => c.includes("cdk deploy"));
    expect(deploys).toHaveLength(1);
    expect(deploys[0]).toContain("skilling:allowedCognitoSub=abc");
    expect(deploys[0]).toContain("skilling:cloudfrontDistributionId=DIST");
    expect(f.commands.some((c) => c.includes("admin-create-user"))).toBe(false);
  });

  it("changes nothing when declined, or with --check", async () => {
    const declined = fake({ confirm: false });
    await run(EMAIL, declined);
    expect(declined.mutations()).toEqual([]);

    const checked = fake();
    await run([...EMAIL, "--check"], checked);
    expect(checked.mutations()).toEqual([]);
    expect(checked.saved()).toBeNull();
  });

  it("stops on expired credentials", async () => {
    const f = fake({ expired: true });
    await expect(run(EMAIL, f)).rejects.toThrow(/aws login/);
    expect(f.mutations()).toEqual([]);
  });

  it("never prints the origin secret", async () => {
    const f = fake({
      config: {
        alertEmail: "me@skilling.test",
        originVerifySecret: "hunter2",
      },
    });
    await run([], f);
    expect(f.logs.join("\n")).not.toContain("hunter2");
    expect(redact("-c skilling:originVerifySecret=hunter2")).not.toContain(
      "hunter2"
    );
  });
});
