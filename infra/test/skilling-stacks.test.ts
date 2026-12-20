import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import * as cdk from "aws-cdk-lib";
import { Annotations, Match, Template } from "aws-cdk-lib/assertions";
import { AwsSolutionsChecks } from "cdk-nag";
import { describe, expect, it } from "vitest";
import { SkillingAppStack } from "../lib/appStack.js";
import { resolveSkillingConfig } from "../lib/config.js";
import { SkillingStatefulStack } from "../lib/statefulStack.js";

const INFRA_ROOT = path.resolve(import.meta.dirname, "..");
const DEFAULT_CDK_CONTEXT = JSON.parse(
  fs.readFileSync(path.join(INFRA_ROOT, "cdk.json"), "utf8")
).context as Record<string, unknown>;

function buildStacks(contextOverrides: Record<string, unknown> = {}) {
  const app = new cdk.App({
    context: {
      ...DEFAULT_CDK_CONTEXT,
      ...contextOverrides,
    },
  });
  const config = resolveSkillingConfig(app);
  const env: cdk.Environment = {
    account: "123456789012",
    region: config.region,
  };
  const stateful = new SkillingStatefulStack(app, "SkillingStatefulStack", {
    env,
    config,
  });
  const appStack = new SkillingAppStack(app, "SkillingAppStack", {
    env,
    config,
    stateful,
  });
  const nagChecks = new AwsSolutionsChecks(app, {
    verbose: true,
    writeSuppressionsToCloudFormation: true,
  });
  cdk.Validations.of(app).addPlugins(nagChecks);
  return { app, stateful, appStack, nagChecks };
}

function loadSpaRewriteHandler(): (event: {
  request: {
    method: string;
    uri: string;
    querystring?: Record<string, { value: string }>;
  };
}) => {
  method: string;
  uri: string;
  querystring?: Record<string, { value: string }>;
} {
  const source = fs.readFileSync(
    path.join(INFRA_ROOT, "cloudfront/spaRewrite.js"),
    "utf8"
  );
  const context: Record<string, unknown> = {};
  vm.createContext(context);
  vm.runInContext(`${source}\nthis.__handler = handler;`, context);
  return context.__handler as ReturnType<typeof loadSpaRewriteHandler>;
}

describe("Skilling CDK stacks & CloudFront SPA rewrite", () => {
  it("satisfies cdk-nag, stateful locks, Cognito PKCE/MFA, S3 isolation, dual OAC permissions, and free-tier budgets under default cdk.json flags", () => {
    const { app, stateful, appStack, nagChecks } = buildStacks();

    const nagReport = nagChecks.validateScope(app);
    expect(nagReport.violations).toEqual([]);
    expect(nagReport.success).toBe(true);

    // Full synth validates plugins & bundles without Docker.
    expect(() => app.synth()).not.toThrow();

    expect(Annotations.fromStack(stateful).findError("*", Match.anyValue())).toEqual([]);
    expect(Annotations.fromStack(stateful).findWarning("*", Match.anyValue())).toEqual([]);
    expect(Annotations.fromStack(appStack).findError("*", Match.anyValue())).toEqual([]);
    expect(Annotations.fromStack(appStack).findWarning("*", Match.anyValue())).toEqual([]);

    const statefulTemplate = Template.fromStack(stateful);
    const appTemplate = Template.fromStack(appStack);
    const statefulJson = statefulTemplate.toJSON() as {
      Resources: Record<
        string,
        {
          Type: string;
          DeletionPolicy?: string;
          UpdateReplacePolicy?: string;
          Properties: Record<string, unknown>;
        }
      >;
    };
    const appJson = appTemplate.toJSON() as {
      Resources: Record<
        string,
        {
          Type: string;
          Properties: Record<string, unknown>;
        }
      >;
    };

    // Locked stateful logical IDs & retention guarantees
    for (const logicalId of [
      "SkillingDsqlCluster",
      "SkillingUserPool",
      "SkillingUserPoolClient",
      "SkillingUserPoolDomain",
      "SkillingManagedLoginBranding",
      "SkillingSpaBucket",
      "SkillingBackupBucket",
      "SkillingSocraticV2Profile",
      "SkillingSynthesisV2Profile",
      "SkillingExtractionV3Profile",
    ]) {
      expect(statefulJson.Resources[logicalId]).toBeDefined();
    }

    for (const profileId of [
      "SkillingSocraticV2Profile",
      "SkillingSynthesisV2Profile",
      "SkillingExtractionV3Profile",
    ]) {
      const profileProps = statefulJson.Resources[profileId]?.Properties as {
        ModelSource?: { CopyFrom?: unknown };
      };
      expect(JSON.stringify(profileProps.ModelSource?.CopyFrom)).toContain(
        "us.amazon.ergo-1.0"
      );
    }

    for (const retainedId of [
      "SkillingDsqlCluster",
      "SkillingUserPool",
      "SkillingSpaBucket",
      "SkillingBackupBucket",
    ]) {
      const resource = statefulJson.Resources[retainedId];
      expect(resource).toBeDefined();
      expect(resource?.DeletionPolicy).toBe("Retain");
      expect(resource?.UpdateReplacePolicy).toBe("Retain");
    }

    statefulTemplate.hasResourceProperties("AWS::DSQL::Cluster", {
      DeletionProtectionEnabled: true,
    });

    // Zero customer-managed KMS keys when enableKmsCmk is false ($0/mo fixed cost)
    statefulTemplate.resourceCountIs("AWS::KMS::Key", 0);

    // Cognito Essentials tier + mandatory TOTP MFA + Managed Login v2 + PKCE rotation invariant
    statefulTemplate.hasResourceProperties("AWS::Cognito::UserPool", {
      UserPoolTier: "ESSENTIALS",
      DeletionProtection: "ACTIVE",
      MfaConfiguration: "ON",
      EnabledMfas: ["SOFTWARE_TOKEN_MFA"],
      AdminCreateUserConfig: {
        AllowAdminCreateUserOnly: true,
      },
      Policies: {
        PasswordPolicy: {
          MinimumLength: 12,
          RequireLowercase: true,
          RequireUppercase: true,
          RequireNumbers: true,
          RequireSymbols: true,
        },
      },
    });

    statefulTemplate.hasResourceProperties("AWS::Cognito::UserPoolDomain", {
      ManagedLoginVersion: 2,
    });

    statefulTemplate.hasResourceProperties("AWS::Cognito::ManagedLoginBranding", {
      UseCognitoProvidedValues: true,
    });

    const userPoolClientRes = statefulJson.Resources.SkillingUserPoolClient;
    if (!userPoolClientRes) {
      throw new Error("Expected SkillingUserPoolClient resource");
    }
    const clientProps = userPoolClientRes.Properties as {
      ExplicitAuthFlows?: string[];
      RefreshTokenRotation?: { Feature?: string; RetryGracePeriodSeconds?: number };
      AllowedOAuthFlows?: string[];
      AllowedOAuthScopes?: string[];
      GenerateSecret?: boolean;
      EnableTokenRevocation?: boolean;
    };
    expect(clientProps.GenerateSecret).toBe(false);
    expect(clientProps.EnableTokenRevocation).toBe(true);
    expect(clientProps.AllowedOAuthFlows).toEqual(["code"]);
    expect(clientProps.AllowedOAuthScopes).toEqual(["openid", "email"]);
    expect(clientProps.ExplicitAuthFlows).toEqual(["ALLOW_USER_SRP_AUTH"]);
    expect(clientProps.ExplicitAuthFlows).not.toContain("ALLOW_REFRESH_TOKEN_AUTH");
    expect(clientProps.RefreshTokenRotation).toEqual({
      Feature: "ENABLED",
      RetryGracePeriodSeconds: 30,
    });

    // Strict S3 bucket isolation: SpaBucket allows CloudFront OAC, BackupBucket never does
    const bucketPolicies = Object.values(statefulJson.Resources).filter(
      (r) => r.Type === "AWS::S3::BucketPolicy"
    );
    expect(bucketPolicies).toHaveLength(2);
    const spaBucketPolicy = bucketPolicies.find((p) =>
      JSON.stringify(p.Properties.Bucket).includes("SkillingSpaBucket")
    )!;
    const backupBucketPolicy = bucketPolicies.find((p) =>
      JSON.stringify(p.Properties.Bucket).includes("SkillingBackupBucket")
    )!;

    expect(JSON.stringify(spaBucketPolicy.Properties.PolicyDocument)).toContain(
      "cloudfront.amazonaws.com"
    );
    expect(JSON.stringify(spaBucketPolicy.Properties.PolicyDocument)).toContain(
      "s3:GetObject"
    );
    expect(JSON.stringify(backupBucketPolicy.Properties.PolicyDocument)).not.toContain(
      "cloudfront.amazonaws.com"
    );
    expect(JSON.stringify(backupBucketPolicy.Properties.PolicyDocument)).toContain(
      "aws:SecureTransport"
    );

    const backupBucketRes = statefulJson.Resources.SkillingBackupBucket;
    if (!backupBucketRes) {
      throw new Error("Expected SkillingBackupBucket resource");
    }
    const backupBucketProps = backupBucketRes.Properties as {
      LifecycleConfiguration?: {
        Rules?: Array<{ Prefix?: string; ExpirationInDays?: number }>;
      };
    };
    expect(
      backupBucketProps.LifecycleConfiguration?.Rules?.some(
        (rule) => rule.Prefix === "backups/" && rule.ExpirationInDays === 90
      )
    ).toBe(true);

    // Least-privilege SkillingApiLambdaRole: zero ManagedPolicyArns, zero s3:*, zero dsql:DbConnectAdmin, zero ssm:PutParameter
    const apiRole = Object.values(appJson.Resources).find(
      (r) =>
        r.Type === "AWS::IAM::Role" &&
        String(r.Properties.Description ?? "").includes("Skilling API Lambda")
    )!;
    expect(apiRole.Properties.ManagedPolicyArns).toBeUndefined();

    const apiRuntimePolicy = Object.entries(appJson.Resources).find(
      ([logicalId, r]) =>
        r.Type === "AWS::IAM::Policy" &&
        logicalId.startsWith("SkillingApiRuntimePolicy")
    )![1];
    const apiPolicyText = JSON.stringify(apiRuntimePolicy.Properties.PolicyDocument);
    expect(apiPolicyText).toContain("dsql:DbConnect");
    expect(apiPolicyText).not.toContain("dsql:DbConnectAdmin");
    expect(apiPolicyText).toContain("bedrock:InvokeModelWithResponseStream");
    expect(apiPolicyText).toContain("foundation-model/amazon.ergo-*");
    expect(apiPolicyText).not.toContain("inference-profile/global.*");
    expect(apiPolicyText).toContain("bedrock:ListInferenceProfiles");
    expect(apiPolicyText).toContain("ssm:GetParametersByPath");
    expect(apiPolicyText).not.toContain("ssm:PutParameter");
    expect(apiPolicyText).not.toContain("s3:");
    expect(apiPolicyText).toContain("alias/aws/ssm");

    // Dual CloudFront -> Function URL AWS_IAM permissions (InvokeFunctionUrl + InvokeFunction w/ InvokedViaFunctionUrl)
    const lambdaPermissions = Object.values(appJson.Resources).filter(
      (r) => r.Type === "AWS::Lambda::Permission"
    );
    const cfUrlPerm = lambdaPermissions.find(
      (p) =>
        p.Properties.Principal === "cloudfront.amazonaws.com" &&
        p.Properties.Action === "lambda:InvokeFunctionUrl"
    );
    const cfInvokePerm = lambdaPermissions.find(
      (p) =>
        p.Properties.Principal === "cloudfront.amazonaws.com" &&
        p.Properties.Action === "lambda:InvokeFunction" &&
        p.Properties.InvokedViaFunctionUrl === true
    );
    expect(cfUrlPerm).toBeDefined();
    expect(cfUrlPerm?.Properties.FunctionUrlAuthType).toBe("AWS_IAM");
    expect(cfUrlPerm?.Properties.SourceArn).toBeDefined();
    expect(cfUrlPerm?.Properties.SourceAccount).toBe("123456789012");

    expect(cfInvokePerm).toBeDefined();
    expect(cfInvokePerm?.Properties.SourceArn).toBeDefined();
    expect(cfInvokePerm?.Properties.SourceAccount).toBe("123456789012");

    // CloudFront distribution behaviors & SSE streaming requirements
    const distribution = Object.values(appJson.Resources).find(
      (r) => r.Type === "AWS::CloudFront::Distribution"
    )!;
    const distConfig = distribution.Properties.DistributionConfig as {
      CustomErrorResponses?: unknown;
      Origins: Array<{
        Id: string;
        CustomOriginConfig?: { OriginReadTimeout?: number };
      }>;
      DefaultCacheBehavior: {
        Compress?: boolean;
        FunctionAssociations?: unknown[];
        ResponseHeadersPolicyId?: unknown;
      };
      CacheBehaviors: Array<{
        PathPattern: string;
        Compress?: boolean;
        ViewerProtocolPolicy?: string;
        TargetOriginId: string;
        FunctionAssociations?: unknown[];
      }>;
    };
    expect(distConfig.CustomErrorResponses).toBeUndefined();
    expect(distConfig.DefaultCacheBehavior.Compress).toBe(true);
    expect(distConfig.DefaultCacheBehavior.FunctionAssociations).toHaveLength(1);

    const apiBehavior = distConfig.CacheBehaviors.find(
      (b) => b.PathPattern === "/api/*"
    )!;
    expect(apiBehavior.Compress).toBe(false);
    expect(apiBehavior.ViewerProtocolPolicy).toBe("https-only");
    expect(apiBehavior.FunctionAssociations).toBeUndefined();
    const apiOriginDef = distConfig.Origins.find(
      (o) => o.Id === apiBehavior.TargetOriginId
    )!;
    expect(apiOriginDef.CustomOriginConfig?.OriginReadTimeout).toBe(60);

    const assetsBehavior = distConfig.CacheBehaviors.find(
      (b) => b.PathPattern === "/assets/*"
    )!;
    expect(assetsBehavior.Compress).toBe(true);
    expect(assetsBehavior.FunctionAssociations).toBeUndefined();

    // Free-tier CloudWatch & Billing control discipline
    appTemplate.resourceCountIs("AWS::Logs::LogGroup", 3);
    appTemplate.allResourcesProperties("AWS::Logs::LogGroup", {
      RetentionInDays: 30,
      LogGroupClass: "STANDARD",
    });

    const alarms = Object.values(appJson.Resources).filter(
      (r) => r.Type === "AWS::CloudWatch::Alarm"
    );
    expect(alarms).toHaveLength(7);
    const totalAlarmMetrics = alarms.reduce((sum, alarm) => {
      const props = alarm.Properties as {
        Metrics?: Array<{ MetricStat?: unknown }>;
      };
      if (Array.isArray(props.Metrics)) {
        return sum + props.Metrics.filter((m) => Boolean(m.MetricStat)).length;
      }
      return sum + 1;
    }, 0);
    expect(totalAlarmMetrics).toBe(8);
    appTemplate.resourceCountIs("AWS::CloudWatch::CompositeAlarm", 0);
    expect(JSON.stringify(appJson)).not.toContain("ANOMALY_DETECTION_BAND");

    appTemplate.resourceCountIs("AWS::Budgets::Budget", 2);
    appTemplate.resourceCountIs("AWS::Budgets::BudgetsAction", 1);
    appTemplate.resourceCountIs("AWS::CE::AnomalySubscription", 1);
  });

  it("synthesizes optional WAFv2, KMS CMK, AWS Backup, custom domain, localhost callback & GitHub OIDC roles with zero cdk-nag violations", () => {
    const { app, stateful, appStack, nagChecks } = buildStacks({
      "skilling:enableWaf": true,
      "skilling:enableKmsCmk": true,
      "skilling:enableAwsBackup": true,
      "skilling:enableAccessLogs": true,
      "skilling:reservedConcurrency": 5,
      "skilling:customDomain": "skilling.example.com",
      "skilling:hostedZoneId": "Z1234567890",
      "skilling:allowLocalhostAuthCallback": true,
      "skilling:githubRepository": "owner/skilling",
      "skilling:cloudfrontDistributionId": "EDFDVBD6EXAMPLE",
    });

    const nagReport = nagChecks.validateScope(app);
    expect(nagReport.violations).toEqual([]);
    expect(nagReport.success).toBe(true);
    expect(() => app.synth()).not.toThrow();

    expect(Annotations.fromStack(stateful).findError("*", Match.anyValue())).toEqual([]);
    expect(Annotations.fromStack(stateful).findWarning("*", Match.anyValue())).toEqual([]);
    expect(Annotations.fromStack(appStack).findError("*", Match.anyValue())).toEqual([]);
    expect(Annotations.fromStack(appStack).findWarning("*", Match.anyValue())).toEqual([]);

    const statefulTemplate = Template.fromStack(stateful);
    const appTemplate = Template.fromStack(appStack);

    statefulTemplate.resourceCountIs("AWS::KMS::Key", 1);
    statefulTemplate.resourceCountIs("AWS::Backup::BackupPlan", 1);
    statefulTemplate.hasResourceProperties("AWS::Cognito::UserPoolClient", {
      CallbackURLs: [
        "https://skilling.example.com/auth/callback",
        "http://localhost:5173/auth/callback",
      ],
      LogoutURLs: [
        "https://skilling.example.com/",
        "http://localhost:5173/",
      ],
    });

    appTemplate.resourceCountIs("AWS::WAFv2::WebACL", 1);
    appTemplate.resourceCountIs("AWS::Route53::RecordSet", 2);
    appTemplate.hasResourceProperties("AWS::Lambda::Function", {
      ReservedConcurrentExecutions: 5,
    });
    appTemplate.hasResourceProperties("AWS::IAM::Role", {
      RoleName: "SkillingGitHubDeployRole",
    });
    appTemplate.hasResourceProperties("AWS::IAM::Role", {
      RoleName: "SkillingGitHubDiffRole",
    });
  });

  it("formats immutable GitHub OIDC sub claims when owner and repository IDs are provided", () => {
    const { app, appStack, nagChecks } = buildStacks({
      "skilling:githubRepository": "j1mc/skilling",
      "skilling:githubRepositoryOwnerId": "718362",
      "skilling:githubRepositoryId": "1468085127",
    });

    const nagReport = nagChecks.validateScope(app);
    expect(nagReport.violations).toEqual([]);
    expect(nagReport.success).toBe(true);
    expect(() => app.synth()).not.toThrow();

    const appTemplate = Template.fromStack(appStack);
    appTemplate.hasResourceProperties("AWS::IAM::Role", {
      RoleName: "SkillingGitHubDeployRole",
      AssumeRolePolicyDocument: {
        Statement: Match.arrayWith([
          Match.objectLike({
            Action: "sts:AssumeRoleWithWebIdentity",
            Condition: {
              StringEquals: {
                "token.actions.githubusercontent.com:aud": "sts.amazonaws.com",
                "token.actions.githubusercontent.com:sub":
                  "repo:j1mc@718362/skilling@1468085127:environment:production",
              },
            },
          }),
        ]),
      },
    });
    appTemplate.hasResourceProperties("AWS::IAM::Role", {
      RoleName: "SkillingGitHubDiffRole",
      AssumeRolePolicyDocument: {
        Statement: Match.arrayWith([
          Match.objectLike({
            Action: "sts:AssumeRoleWithWebIdentity",
            Condition: {
              StringEquals: {
                "token.actions.githubusercontent.com:aud": "sts.amazonaws.com",
              },
              StringLike: {
                "token.actions.githubusercontent.com:sub":
                  "repo:j1mc@718362/skilling@1468085127:*",
              },
            },
          }),
        ]),
      },
    });

    expect(() =>
      buildStacks({
        "skilling:githubRepository": "j1mc/skilling",
        "skilling:githubRepositoryOwnerId": "718362",
      })
    ).toThrow(/githubRepositoryOwnerId.*githubRepositoryId/);
  });

  it("rewrites extensionless SPA routes to /index.html while preserving API, asset, dotted, and non-GET requests", () => {
    const rewrite = loadSpaRewriteHandler();

    const run = (method: string, uri: string) =>
      rewrite({
        request: {
          method,
          uri,
          querystring: { code: { value: "abc" } },
        },
      });

    expect(run("GET", "/").uri).toBe("/index.html");
    expect(run("GET", "/learn/topic-1").uri).toBe("/index.html");
    expect(run("GET", "/review/study").uri).toBe("/index.html");
    expect(run("GET", "/kb/btree-index").uri).toBe("/index.html");
    expect(run("GET", "/settings").uri).toBe("/index.html");
    const callbackRes = run("GET", "/auth/callback");
    expect(callbackRes.uri).toBe("/index.html");
    expect(callbackRes.querystring).toEqual({ code: { value: "abc" } });

    expect(run("GET", "/favicon.ico").uri).toBe("/favicon.ico");
    expect(run("GET", "/robots.txt").uri).toBe("/robots.txt");
    expect(run("GET", "/index.html").uri).toBe("/index.html");
    expect(run("GET", "/backups/skilling-2026-11-19.json.gz").uri).toBe(
      "/backups/skilling-2026-11-19.json.gz"
    );
    expect(run("GET", "/api/health").uri).toBe("/api/health");
    expect(run("GET", "/assets/index-123abc.js").uri).toBe(
      "/assets/index-123abc.js"
    );
    expect(run("POST", "/api/topics").uri).toBe("/api/topics");
  });
});
