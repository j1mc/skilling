import path from "node:path";
import * as cdk from "aws-cdk-lib";
import { Duration, RemovalPolicy, Stack, Validations } from "aws-cdk-lib";
import * as budgets from "aws-cdk-lib/aws-budgets";
import * as ce from "aws-cdk-lib/aws-ce";
import * as acm from "aws-cdk-lib/aws-certificatemanager";
import * as cloudfront from "aws-cdk-lib/aws-cloudfront";
import * as origins from "aws-cdk-lib/aws-cloudfront-origins";
import * as cloudwatch from "aws-cdk-lib/aws-cloudwatch";
import * as cwActions from "aws-cdk-lib/aws-cloudwatch-actions";
import * as iam from "aws-cdk-lib/aws-iam";
import * as lambda from "aws-cdk-lib/aws-lambda";
import * as nodejs from "aws-cdk-lib/aws-lambda-nodejs";
import * as logs from "aws-cdk-lib/aws-logs";
import * as route53 from "aws-cdk-lib/aws-route53";
import * as targets from "aws-cdk-lib/aws-route53-targets";
import * as s3 from "aws-cdk-lib/aws-s3";
import * as scheduler from "aws-cdk-lib/aws-scheduler";
import * as sns from "aws-cdk-lib/aws-sns";
import * as snsSubscriptions from "aws-cdk-lib/aws-sns-subscriptions";
import * as wafv2 from "aws-cdk-lib/aws-wafv2";
import type { Construct } from "constructs";
import type { SkillingInfraConfig } from "./config.js";
import type { SkillingStatefulStack } from "./statefulStack.js";

const SSM_CIRCUIT_BREAKER_PARAM = "/skilling/prod/runtime/circuit-open";
const ESM_CREATE_REQUIRE_BANNER =
  "import { createRequire as __skillingCreateRequire } from 'node:module'; const require = __skillingCreateRequire(import.meta.url);";

function flattenCfnRefForNag(value: unknown): string {
  if (value === undefined) return "";
  if (typeof value === "string") {
    return value.replace(/\$\{/g, "<").replace(/\}/g, ">");
  }
  if (value && typeof value === "object") {
    const obj = value as Record<string, unknown>;
    if (Array.isArray(obj["Fn::Join"])) {
      const [delim, items] = obj["Fn::Join"] as [string, unknown[]];
      return items.map(flattenCfnRefForNag).join(delim);
    }
    if (obj["Fn::Sub"] !== undefined) {
      return flattenCfnRefForNag(obj["Fn::Sub"]);
    }
    if (Array.isArray(obj["Fn::GetAtt"])) {
      const [res, attr] = obj["Fn::GetAtt"] as [unknown, unknown];
      return `<${flattenCfnRefForNag(res)}.${flattenCfnRefForNag(attr)}>`;
    }
    if (obj["Fn::ImportValue"] !== undefined) {
      return flattenCfnRefForNag(obj["Fn::ImportValue"]);
    }
    if (obj.Ref !== undefined) {
      return `<${flattenCfnRefForNag(obj.Ref)}>`;
    }
  }
  return JSON.stringify(value);
}

function acknowledgeIam5Resource(
  scope: Construct,
  stack: Stack,
  resourceExpr: string,
  reason: string
): void {
  const flattened = flattenCfnRefForNag(stack.resolve(resourceExpr));
  Validations.of(scope).acknowledge({
    id: `AwsSolutions-IAM5[Resource::${flattened}]`,
    reason,
  });
}

/**
 * CloudFront S3 OAC Origin bound to an imported cross-stack bucket attribute ref
 * without mutating the StatefulStack bucket policy (avoids cyclic references and
 * suppresses CDK's imported-bucket OAC warning because StatefulStack owns the policy).
 */
class CrossStackS3OacOrigin extends cloudfront.OriginBase {
  private readonly oacId: string;

  constructor(
    bucketRegionalDomainName: string,
    originAccessControlId: string,
    props?: cloudfront.OriginProps
  ) {
    super(bucketRegionalDomainName, props);
    this.oacId = originAccessControlId;
  }

  public override bind(
    scope: Construct,
    options: cloudfront.OriginBindOptions
  ): cloudfront.OriginBindConfig {
    const base = super.bind(scope, options);
    return {
      ...base,
      originProperty: base.originProperty
        ? {
            ...base.originProperty,
            originAccessControlId: this.oacId,
          }
        : undefined,
    };
  }

  protected override renderS3OriginConfig(): cloudfront.CfnDistribution.S3OriginConfigProperty {
    return {
      originAccessIdentity: "",
    };
  }
}

export interface SkillingAppStackProps extends cdk.StackProps {
  readonly config: SkillingInfraConfig;
  readonly stateful: SkillingStatefulStack;
}

export class SkillingAppStack extends Stack {
  public readonly apiFunction: nodejs.NodejsFunction;
  public readonly apiFunctionUrl: lambda.FunctionUrl;
  public readonly backupExportFunction: nodejs.NodejsFunction;
  public readonly circuitBreakerFunction: nodejs.NodejsFunction;
  public readonly distribution: cloudfront.Distribution;

  constructor(scope: Construct, id: string, props: SkillingAppStackProps) {
    super(scope, id, {
      ...props,
      terminationProtection: true,
    });

    const { config, stateful } = props;
    const sharedKmsKey = stateful.sharedKmsKey;

    // Explicit 30-day Standard CloudWatch LogGroups (zero Infrequent Access / Never Expire).
    const apiLogGroup = new logs.LogGroup(this, "SkillingApiLogGroup", {
      logGroupName: "/aws/lambda/skilling-api",
      retention: logs.RetentionDays.ONE_MONTH,
      logGroupClass: logs.LogGroupClass.STANDARD,
      encryptionKey: sharedKmsKey,
      removalPolicy: RemovalPolicy.DESTROY,
    });

    const backupLogGroup = new logs.LogGroup(this, "SkillingBackupLogGroup", {
      logGroupName: "/aws/lambda/skilling-backup",
      retention: logs.RetentionDays.ONE_MONTH,
      logGroupClass: logs.LogGroupClass.STANDARD,
      encryptionKey: sharedKmsKey,
      removalPolicy: RemovalPolicy.DESTROY,
    });

    const circuitBreakerLogGroup = new logs.LogGroup(
      this,
      "SkillingCircuitBreakerLogGroup",
      {
        logGroupName: "/aws/lambda/skilling-circuit-breaker",
        retention: logs.RetentionDays.ONE_MONTH,
        logGroupClass: logs.LogGroupClass.STANDARD,
        encryptionKey: sharedKmsKey,
        removalPolicy: RemovalPolicy.DESTROY,
      }
    );

    const lambdaTrustPrincipal = new iam.ServicePrincipal(
      "lambda.amazonaws.com",
      {
        conditions: {
          StringEquals: { "aws:SourceAccount": this.account },
        },
      }
    );

    // Least-privilege SkillingApiLambdaRole (zero AWSLambdaBasicExecutionRole, zero s3:*, zero dsql:DbConnectAdmin).
    const apiLambdaRole = new iam.Role(this, "SkillingApiLambdaRole", {
      assumedBy: lambdaTrustPrincipal,
      description:
        "Least-privilege runtime role for Skilling API Lambda (DSQL IAM connect, Bedrock, read-only SSM).",
    });

    const bedrockFoundationResources = [
      "arn:aws:bedrock:*::foundation-model/amazon.ergo-*",
      "arn:aws:bedrock:*::foundation-model/anthropic.claude-sonnet-*",
      "arn:aws:bedrock:*::foundation-model/anthropic.claude-haiku-*",
      "arn:aws:bedrock:*::foundation-model/amazon.nova-*",
      "arn:aws:bedrock:*::foundation-model/deepseek.*",
      "arn:aws:bedrock:*::foundation-model/mistral.*",
      "arn:aws:bedrock:*::foundation-model/google.gemma-*",
    ];
    const usInferenceProfileArn = `arn:${this.partition}:bedrock:${this.region}:${this.account}:inference-profile/us.*`;
    const ssmProviderPrefixArn = `arn:${this.partition}:ssm:${this.region}:${this.account}:parameter/skilling/prod/providers`;
    const ssmProviderChildrenArn = `arn:${this.partition}:ssm:${this.region}:${this.account}:parameter/skilling/prod/providers/*`;
    const ssmRuntimePrefixArn = `arn:${this.partition}:ssm:${this.region}:${this.account}:parameter/skilling/prod/runtime`;
    const ssmRuntimeChildrenArn = `arn:${this.partition}:ssm:${this.region}:${this.account}:parameter/skilling/prod/runtime/*`;

    const apiPolicy = new iam.Policy(this, "SkillingApiRuntimePolicy", {
      statements: [
        new iam.PolicyStatement({
          sid: "CloudWatchLogsWriteScopedGroup",
          actions: ["logs:CreateLogStream", "logs:PutLogEvents"],
          resources: [apiLogGroup.logGroupArn],
        }),
        new iam.PolicyStatement({
          sid: "AuroraDsqlIamConnect",
          actions: ["dsql:DbConnect"],
          resources: [stateful.dsqlClusterArn],
        }),
        new iam.PolicyStatement({
          sid: "BedrockInvokeAllowedInferenceProfiles",
          actions: [
            "bedrock:InvokeModel",
            "bedrock:InvokeModelWithResponseStream",
          ],
          resources: [
            stateful.socraticProfileArn,
            stateful.synthesisProfileArn,
            stateful.extractionProfileArn,
            usInferenceProfileArn,
          ],
        }),
        new iam.PolicyStatement({
          sid: "BedrockInvokeAllowedFoundationModelsCrossRegion",
          actions: [
            "bedrock:InvokeModel",
            "bedrock:InvokeModelWithResponseStream",
          ],
          resources: bedrockFoundationResources,
        }),
        new iam.PolicyStatement({
          sid: "BedrockListInferenceProfilesInRegion",
          actions: ["bedrock:ListInferenceProfiles"],
          resources: ["*"],
          conditions: {
            StringEquals: {
              "aws:RequestedRegion": this.region,
            },
          },
        }),
        new iam.PolicyStatement({
          sid: "SsmReadOnlyExternalProviderSecretsAndRuntimeFlags",
          actions: [
            "ssm:GetParameter",
            "ssm:GetParameters",
            "ssm:GetParametersByPath",
          ],
          resources: [
            ssmProviderPrefixArn,
            ssmProviderChildrenArn,
            ssmRuntimePrefixArn,
            ssmRuntimeChildrenArn,
          ],
        }),
        new iam.PolicyStatement({
          sid: "KmsDecryptDefaultSsmKeyViaSsmOnly",
          actions: ["kms:Decrypt"],
          resources: [
            sharedKmsKey
              ? sharedKmsKey.keyArn
              : `arn:${this.partition}:kms:${this.region}:${this.account}:key/*`,
          ],
          conditions: sharedKmsKey
            ? {
                StringEquals: {
                  "kms:ViaService": `ssm.${this.region}.amazonaws.com`,
                },
              }
            : {
                StringEquals: {
                  "kms:ViaService": `ssm.${this.region}.amazonaws.com`,
                },
                "ForAnyValue:StringEquals": {
                  "kms:ResourceAliases": "alias/aws/ssm",
                },
                Null: {
                  "kms:ResourceAliases": "false",
                },
              },
        }),
      ],
    });
    apiLambdaRole.attachInlinePolicy(apiPolicy);

    // cdk-nag v3 requires explicit acknowledgment for each narrow wildcard resource.
    for (const wildcardResource of [
      "*",
      usInferenceProfileArn,
      ...bedrockFoundationResources,
      ssmProviderChildrenArn,
      ssmRuntimeChildrenArn,
      ...(sharedKmsKey
        ? []
        : [`arn:${this.partition}:kms:${this.region}:${this.account}:key/*`]),
    ]) {
      acknowledgeIam5Resource(
        apiPolicy,
        this,
        wildcardResource,
        "Wildcard is scoped strictly to read-only bedrock:ListInferenceProfiles in-region, Bedrock cross-region profiles/allowlisted model families, read-only /skilling/prod/* SSM prefix, or alias/aws/ssm KMS key conditioned on kms:ViaService."
      );
    }

    const apiEnv: Record<string, string> = {
      SKILLING_CLOUD_MODE: "true",
      SKILLING_AUTH_MODE: "cognito",
      COGNITO_USER_POOL_ID: stateful.userPool.userPoolId,
      COGNITO_CLIENT_ID: stateful.userPoolClient.userPoolClientId,
      SKILLING_DB_DRIVER: "dsql",
      DSQL_CLUSTER_ENDPOINT: stateful.dsqlEndpoint,
      DSQL_DB_USER: "skilling_app",
      LLM_PROVIDER: "bedrock",
      BEDROCK_PROFILE_SOCRATIC_ARN: stateful.socraticProfileArn,
      BEDROCK_PROFILE_SOCRATIC_TARGET_MODEL: config.bedrockSocraticModel,
      BEDROCK_PROFILE_SYNTHESIS_ARN: stateful.synthesisProfileArn,
      BEDROCK_PROFILE_SYNTHESIS_TARGET_MODEL: config.bedrockSynthesisModel,
      BEDROCK_PROFILE_EXTRACTION_ARN: stateful.extractionProfileArn,
      BEDROCK_PROFILE_EXTRACTION_TARGET_MODEL: config.bedrockExtractionModel,
      SSM_PROVIDER_PATH_PREFIX: "/skilling/prod/providers",
      SSM_CACHE_TTL_MS: "600000",
      SSM_CIRCUIT_BREAKER_PARAM: SSM_CIRCUIT_BREAKER_PARAM,
      OPENAI_ALLOWED_HOSTS: config.openaiAllowedHosts ?? "",
    };
    if (config.allowedCognitoSub) {
      apiEnv.ALLOWED_COGNITO_SUB = config.allowedCognitoSub;
    }
    if (config.originVerifySecret) {
      apiEnv.ORIGIN_VERIFY_SECRET = config.originVerifySecret;
    }

    const repoRoot = path.resolve(import.meta.dirname, "../..");
    const rootLockFile = path.resolve(repoRoot, "package-lock.json");

    const sharedBundling: nodejs.BundlingOptions = {
      format: nodejs.OutputFormat.ESM,
      mainFields: ["module", "main"],
      target: "node22",
      minify: true,
      sourceMap: false,
      externalModules: ["better-sqlite3"],
      banner: ESM_CREATE_REQUIRE_BANNER,
      forceDockerBundling: false,
    };

    // Main VPC-less ARM64 Node 22 streaming API Lambda (< 700 KB gzipped ESM bundle).
    this.apiFunction = new nodejs.NodejsFunction(this, "SkillingApiLambda", {
      projectRoot: repoRoot,
      depsLockFilePath: rootLockFile,
      entry: path.resolve(repoRoot, "src/server/lambda.ts"),
      handler: "handler",
      runtime: lambda.Runtime.NODEJS_22_X,
      architecture: lambda.Architecture.ARM_64,
      memorySize: 512,
      timeout: Duration.seconds(120),
      reservedConcurrentExecutions: config.reservedConcurrency ?? undefined,
      role: apiLambdaRole,
      logGroup: apiLogGroup,
      environment: apiEnv,
      bundling: sharedBundling,
    });

    this.apiFunctionUrl = this.apiFunction.addFunctionUrl({
      authType: lambda.FunctionUrlAuthType.AWS_IAM,
      invokeMode: lambda.InvokeMode.RESPONSE_STREAM,
    });

    // Auxiliary spend circuit-breaker Lambda invoked by CloudWatch alarms.
    const circuitBreakerRole = new iam.Role(
      this,
      "SkillingCircuitBreakerRole",
      {
        assumedBy: lambdaTrustPrincipal,
        description:
          "Least-privilege role allowing SkillingCircuitBreakerFn to trip the SSM spend flag.",
      }
    );
    const circuitBreakerParamArn = `arn:${this.partition}:ssm:${this.region}:${this.account}:parameter${SSM_CIRCUIT_BREAKER_PARAM}`;
    circuitBreakerRole.attachInlinePolicy(
      new iam.Policy(this, "SkillingCircuitBreakerPolicy", {
        statements: [
          new iam.PolicyStatement({
            sid: "CloudWatchLogsWriteScopedGroup",
            actions: ["logs:CreateLogStream", "logs:PutLogEvents"],
            resources: [circuitBreakerLogGroup.logGroupArn],
          }),
          new iam.PolicyStatement({
            sid: "SsmTripRuntimeSpendCircuitBreaker",
            actions: ["ssm:PutParameter"],
            resources: [circuitBreakerParamArn],
          }),
        ],
      })
    );

    this.circuitBreakerFunction = new nodejs.NodejsFunction(
      this,
      "SkillingCircuitBreakerFn",
      {
        entry: path.resolve(import.meta.dirname, "../lambda/circuitBreaker.ts"),
        handler: "handler",
        runtime: lambda.Runtime.NODEJS_22_X,
        architecture: lambda.Architecture.ARM_64,
        memorySize: 128,
        timeout: Duration.seconds(15),
        role: circuitBreakerRole,
        logGroup: circuitBreakerLogGroup,
        environment: {
          SSM_CIRCUIT_BREAKER_PARAM,
        },
        bundling: {
          format: nodejs.OutputFormat.ESM,
          mainFields: ["module", "main"],
          target: "node22",
          minify: true,
          sourceMap: false,
          forceDockerBundling: false,
        },
      }
    );

    // Nightly DSQL logical snapshot export Lambda + EventBridge Scheduler (SELECT-only skilling_backup role).
    const backupLambdaRole = new iam.Role(this, "SkillingBackupLambdaRole", {
      assumedBy: lambdaTrustPrincipal,
      description:
        "Least-privilege role for nightly DSQL logical backup export to SkillingBackupBucket.",
    });
    const backupObjectsArn = `${stateful.backupBucketArn}/backups/*`;
    const backupPolicyStatements = [
      new iam.PolicyStatement({
        sid: "CloudWatchLogsWriteScopedGroup",
        actions: ["logs:CreateLogStream", "logs:PutLogEvents"],
        resources: [backupLogGroup.logGroupArn],
      }),
      new iam.PolicyStatement({
        sid: "AuroraDsqlBackupIamConnect",
        actions: ["dsql:DbConnect"],
        resources: [stateful.dsqlClusterArn],
      }),
      new iam.PolicyStatement({
        sid: "PutSnapshotIntoBackupBucketPrefixOnly",
        actions: ["s3:PutObject"],
        resources: [backupObjectsArn],
      }),
    ];
    if (sharedKmsKey) {
      backupPolicyStatements.push(
        new iam.PolicyStatement({
          sid: "EncryptBackupObjectsWithSharedCmk",
          actions: ["kms:GenerateDataKey", "kms:Decrypt"],
          resources: [sharedKmsKey.keyArn],
        })
      );
    }

    const backupPolicy = new iam.Policy(this, "SkillingBackupRuntimePolicy", {
      statements: backupPolicyStatements,
    });
    backupLambdaRole.attachInlinePolicy(backupPolicy);

    this.backupExportFunction = new nodejs.NodejsFunction(
      this,
      "SkillingBackupExportFn",
      {
        projectRoot: repoRoot,
        depsLockFilePath: rootLockFile,
        entry: path.resolve(import.meta.dirname, "../lambda/backupExport.ts"),
        handler: "handler",
        runtime: lambda.Runtime.NODEJS_22_X,
        architecture: lambda.Architecture.ARM_64,
        memorySize: 256,
        timeout: Duration.seconds(60),
        role: backupLambdaRole,
        logGroup: backupLogGroup,
        environment: {
          SKILLING_CLOUD_MODE: "true",
          SKILLING_DB_DRIVER: "dsql",
          DSQL_CLUSTER_ENDPOINT: stateful.dsqlEndpoint,
          DSQL_DB_USER: "skilling_backup",
          BACKUP_BUCKET_NAME: stateful.backupBucket.bucketName,
        },
        bundling: sharedBundling,
      }
    );

    for (const fn of [
      this.apiFunction,
      this.circuitBreakerFunction,
      this.backupExportFunction,
    ]) {
      Validations.of(fn).acknowledge({
        id: "AwsSolutions-L1",
        reason:
          "Node.js 22 LTS (nodejs22.x) is explicitly pinned per PLAN.md §1.5 and verified across unit and bundle suites.",
      });
    }

    const schedulerRole = new iam.Role(
      this,
      "SkillingBackupSchedulerRole",
      {
        assumedBy: new iam.ServicePrincipal("scheduler.amazonaws.com", {
          conditions: {
            StringEquals: { "aws:SourceAccount": this.account },
          },
        }),
        inlinePolicies: {
          InvokeBackupExportLambda: new iam.PolicyDocument({
            statements: [
              new iam.PolicyStatement({
                actions: ["lambda:InvokeFunction"],
                resources: [this.backupExportFunction.functionArn],
              }),
            ],
          }),
        },
      }
    );

    new scheduler.CfnSchedule(this, "SkillingNightlyBackupSchedule", {
      name: "skilling-nightly-backup",
      description:
        "Exports logical Skilling Aurora DSQL snapshots to SkillingBackupBucket/backups/ daily at 08:00 UTC.",
      scheduleExpression: "cron(0 8 * * ? *)",
      scheduleExpressionTimezone: "UTC",
      flexibleTimeWindow: {
        mode: "FLEXIBLE",
        maximumWindowInMinutes: 15,
      },
      state: "ENABLED",
      target: {
        arn: this.backupExportFunction.functionArn,
        roleArn: schedulerRole.roleArn,
        retryPolicy: {
          maximumRetryAttempts: 2,
          maximumEventAgeInSeconds: 3600,
        },
      },
    });

    // CloudFront Security Headers Policies, SPA Rewrite Function, OAC & Distribution.
    const cognitoAuthDomain = `${stateful.cognitoDomainPrefix}.auth.${this.region}.amazoncognito.com`;
    const spaCsp = [
      "default-src 'self'",
      "script-src 'self'",
      "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
      "font-src 'self' data: https://fonts.gstatic.com",
      "img-src 'self' data: blob:",
      `connect-src 'self' https://${cognitoAuthDomain} https://cognito-idp.${this.region}.amazonaws.com`,
      "frame-ancestors 'none'",
      "base-uri 'self'",
      "object-src 'none'",
      `form-action 'self' https://${cognitoAuthDomain}`,
      "upgrade-insecure-requests",
    ].join("; ");

    const spaSecurityHeaders = new cloudfront.ResponseHeadersPolicy(
      this,
      "SkillingSpaSecurityHeadersPolicy",
      {
        comment:
          "Security headers and strict CSP for Skilling React/Astryx SPA + Cognito PKCE.",
        securityHeadersBehavior: {
          strictTransportSecurity: {
            accessControlMaxAge: Duration.seconds(63072000),
            includeSubdomains: true,
            preload: true,
            override: true,
          },
          contentTypeOptions: { override: true },
          frameOptions: {
            frameOption: cloudfront.HeadersFrameOption.DENY,
            override: true,
          },
          referrerPolicy: {
            referrerPolicy:
              cloudfront.HeadersReferrerPolicy.STRICT_ORIGIN_WHEN_CROSS_ORIGIN,
            override: true,
          },
          contentSecurityPolicy: {
            contentSecurityPolicy: spaCsp,
            override: true,
          },
        },
        customHeadersBehavior: {
          customHeaders: [
            {
              header: "Permissions-Policy",
              value:
                "camera=(), microphone=(), geolocation=(), payment=()",
              override: true,
            },
          ],
        },
      }
    );

    const apiSecurityHeaders = new cloudfront.ResponseHeadersPolicy(
      this,
      "SkillingApiSecurityHeadersPolicy",
      {
        comment:
          "Security headers for /api/* preserving origin Cache-Control: no-cache, no-transform.",
        securityHeadersBehavior: {
          strictTransportSecurity: {
            accessControlMaxAge: Duration.seconds(63072000),
            includeSubdomains: true,
            preload: true,
            override: true,
          },
          contentTypeOptions: { override: true },
          frameOptions: {
            frameOption: cloudfront.HeadersFrameOption.DENY,
            override: true,
          },
          referrerPolicy: {
            referrerPolicy: cloudfront.HeadersReferrerPolicy.NO_REFERRER,
            override: true,
          },
        },
      }
    );

    const spaRewriteFunction = new cloudfront.Function(
      this,
      "SpaRewriteFunction",
      {
        code: cloudfront.FunctionCode.fromFile({
          filePath: path.resolve(
            import.meta.dirname,
            "../cloudfront/spaRewrite.js"
          ),
        }),
        runtime: cloudfront.FunctionRuntime.JS_2_0,
        comment:
          "Rewrites extensionless SPA routes on Default (*) to /index.html; never intercepts /api/* or dotted filenames.",
      }
    );

    let webAclArn: string | undefined;
    if (config.enableWaf) {
      const webAcl = new wafv2.CfnWebACL(this, "SkillingWebAcl", {
        scope: "CLOUDFRONT",
        defaultAction: { allow: {} },
        visibilityConfig: {
          cloudWatchMetricsEnabled: true,
          metricName: "skilling-waf",
          sampledRequestsEnabled: true,
        },
        rules: [
          {
            name: "AWSManagedRulesCommonRuleSet",
            priority: 1,
            overrideAction: { none: {} },
            statement: {
              managedRuleGroupStatement: {
                vendorName: "AWS",
                name: "AWSManagedRulesCommonRuleSet",
              },
            },
            visibilityConfig: {
              cloudWatchMetricsEnabled: true,
              metricName: "skilling-waf-common",
              sampledRequestsEnabled: true,
            },
          },
          {
            name: "SkillingRateLimit1000Per5Min",
            priority: 2,
            action: { block: {} },
            statement: {
              rateBasedStatement: {
                limit: 1000,
                aggregateKeyType: "IP",
              },
            },
            visibilityConfig: {
              cloudWatchMetricsEnabled: true,
              metricName: "skilling-waf-rate-limit",
              sampledRequestsEnabled: true,
            },
          },
        ],
      });
      webAclArn = webAcl.attrArn;
    }

    let hostedZone: route53.IHostedZone | undefined;
    let certificate: acm.ICertificate | undefined;
    if (config.customDomain && config.hostedZoneId) {
      hostedZone = route53.HostedZone.fromHostedZoneAttributes(
        this,
        "SkillingHostedZone",
        {
          hostedZoneId: config.hostedZoneId,
          zoneName: config.customDomain.split(".").slice(-2).join("."),
        }
      );
      certificate = new acm.Certificate(this, "SkillingCustomDomainCert", {
        domainName: config.customDomain,
        validation: acm.CertificateValidation.fromDns(hostedZone),
      });
    }

    const spaOac = new cloudfront.S3OriginAccessControl(
      this,
      "SkillingSpaS3Oac",
      {
        description: "OAC for SkillingSpaBucket static assets.",
        signing: cloudfront.Signing.SIGV4_ALWAYS,
      }
    );
    const spaOrigin = new CrossStackS3OacOrigin(
      stateful.spaBucket.bucketRegionalDomainName,
      spaOac.originAccessControlId
    );

    const apiOac = new cloudfront.FunctionUrlOriginAccessControl(
      this,
      "SkillingApiUrlOac",
      {
        description: "SigV4 OAC for SkillingApiLambda AWS_IAM Function URL.",
        signing: cloudfront.Signing.SIGV4_ALWAYS,
      }
    );
    const apiOrigin = origins.FunctionUrlOrigin.withOriginAccessControl(
      this.apiFunctionUrl,
      {
        originAccessControl: apiOac,
        readTimeout: Duration.seconds(60),
        customHeaders: config.originVerifySecret
          ? { "x-origin-verify": config.originVerifySecret }
          : undefined,
      }
    );

    this.distribution = new cloudfront.Distribution(
      this,
      "SkillingDistribution",
      {
        comment:
          "Skilling single-origin SPA + streaming SSE API over CloudFront OAC.",
        priceClass: cloudfront.PriceClass.PRICE_CLASS_100,
        httpVersion: cloudfront.HttpVersion.HTTP2_AND_3,
        webAclId: webAclArn,
        domainNames: config.customDomain ? [config.customDomain] : undefined,
        certificate,
        minimumProtocolVersion: certificate
          ? cloudfront.SecurityPolicyProtocol.TLS_V1_2_2021
          : undefined,
        enableLogging: config.enableAccessLogs,
        logBucket: config.enableAccessLogs
          ? stateful.accessLogsBucket
          : undefined,
        logFilePrefix: config.enableAccessLogs ? "cloudfront/" : undefined,
        defaultBehavior: {
          origin: spaOrigin,
          allowedMethods: cloudfront.AllowedMethods.ALLOW_GET_HEAD,
          viewerProtocolPolicy:
            cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
          cachePolicy: cloudfront.CachePolicy.CACHING_DISABLED,
          responseHeadersPolicy: spaSecurityHeaders,
          compress: true,
          functionAssociations: [
            {
              function: spaRewriteFunction,
              eventType: cloudfront.FunctionEventType.VIEWER_REQUEST,
            },
          ],
        },
        additionalBehaviors: {
          "/api/*": {
            origin: apiOrigin,
            allowedMethods: cloudfront.AllowedMethods.ALLOW_ALL,
            viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.HTTPS_ONLY,
            cachePolicy: cloudfront.CachePolicy.CACHING_DISABLED,
            originRequestPolicy:
              cloudfront.OriginRequestPolicy.ALL_VIEWER_EXCEPT_HOST_HEADER,
            responseHeadersPolicy: apiSecurityHeaders,
            compress: false,
          },
          "/assets/*": {
            origin: spaOrigin,
            allowedMethods: cloudfront.AllowedMethods.ALLOW_GET_HEAD,
            viewerProtocolPolicy:
              cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
            cachePolicy: cloudfront.CachePolicy.CACHING_OPTIMIZED,
            responseHeadersPolicy: spaSecurityHeaders,
            compress: true,
          },
        },
      }
    );

    // Harden CDK-generated Function URL OAC permissions with explicit SourceAccount + FunctionUrlAuthType,
    // and guarantee both lambda:InvokeFunctionUrl + lambda:InvokeFunction (InvokedViaFunctionUrl: true) exist.
    const distributionPermissions = this.distribution.node
      .findAll()
      .filter((c): c is lambda.CfnPermission => c instanceof lambda.CfnPermission);

    let hasInvokeFunctionUrl = false;
    let hasInvokeFunctionViaUrl = false;
    for (const perm of distributionPermissions) {
      perm.sourceAccount = this.account;
      if (perm.action === "lambda:InvokeFunctionUrl") {
        hasInvokeFunctionUrl = true;
        perm.functionUrlAuthType = lambda.FunctionUrlAuthType.AWS_IAM;
      } else if (
        perm.action === "lambda:InvokeFunction" &&
        perm.invokedViaFunctionUrl === true
      ) {
        hasInvokeFunctionViaUrl = true;
      }
    }

    const distributionArn = `arn:${this.partition}:cloudfront::${this.account}:distribution/${this.distribution.distributionId}`;
    if (!hasInvokeFunctionUrl) {
      this.apiFunction.addPermission("AllowCloudFrontInvokeFunctionUrl", {
        scope: this.distribution,
        principal: new iam.ServicePrincipal("cloudfront.amazonaws.com"),
        action: "lambda:InvokeFunctionUrl",
        functionUrlAuthType: lambda.FunctionUrlAuthType.AWS_IAM,
        sourceArn: distributionArn,
        sourceAccount: this.account,
      });
    }
    if (!hasInvokeFunctionViaUrl) {
      this.apiFunction.addPermission("AllowCloudFrontInvokeFunctionViaUrl", {
        scope: this.distribution,
        principal: new iam.ServicePrincipal("cloudfront.amazonaws.com"),
        action: "lambda:InvokeFunction",
        invokedViaFunctionUrl: true,
        sourceArn: distributionArn,
        sourceAccount: this.account,
      });
    }

    if (hostedZone && config.customDomain) {
      const target = route53.RecordTarget.fromAlias(
        new targets.CloudFrontTarget(this.distribution)
      );
      new route53.ARecord(this, "SkillingAliasRecordA", {
        zone: hostedZone,
        recordName: config.customDomain,
        target,
      });
      new route53.AaaaRecord(this, "SkillingAliasRecordAAAA", {
        zone: hostedZone,
        recordName: config.customDomain,
        target,
      });
    }

    // SNS Alert Topic (TLS-enforced via enforceSSL: true).
    const alarmTopic = new sns.Topic(this, "SkillingAlarmTopic", {
      enforceSSL: true,
      masterKey: sharedKmsKey,
    });
    alarmTopic.addSubscription(
      new snsSubscriptions.EmailSubscription(config.alertEmail)
    );

    if (!config.enableKmsCmk) {
      Validations.of(alarmTopic).acknowledge({
        id: "AwsSolutions-SNS2",
        reason:
          "Customer-managed KMS key for SNS is disabled by default ($1.00/mo savings; CloudWatch cannot publish to alias/aws/sns); topic carries zero PII and enforces TLS via AwsSolutions-SNS3.",
      });
    }

    const snsAction = new cwActions.SnsAction(alarmTopic);
    const circuitBreakerAction = new cwActions.LambdaAction(
      this.circuitBreakerFunction,
      { useUniquePermissionId: true }
    );

    // 7 CloudWatch Alarms = 8 / 10 Free-Tier Standard-Resolution Metrics (0 Composite / 0 Anomaly Band).
    const apiInvocationsMetric = this.apiFunction.metricInvocations({
      period: Duration.seconds(60),
      statistic: "Sum",
    });
    const apiErrorsMetric = this.apiFunction.metricErrors({
      period: Duration.seconds(60),
      statistic: "Sum",
    });

    const apiErrorRateAlarm = new cloudwatch.Alarm(
      this,
      "SkillingApi-ErrorRate",
      {
        alarmName: "SkillingApi-ErrorRate",
        alarmDescription: "Skilling API Lambda 5xx error rate exceeds 5%.",
        metric: new cloudwatch.MathExpression({
          expression: "IF(invocations > 0, errors * 100 / invocations, 0)",
          usingMetrics: {
            invocations: apiInvocationsMetric,
            errors: apiErrorsMetric,
          },
          period: Duration.seconds(60),
        }),
        threshold: 5,
        evaluationPeriods: 3,
        datapointsToAlarm: 2,
        comparisonOperator:
          cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD,
        treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
      }
    );
    apiErrorRateAlarm.addAlarmAction(snsAction);

    const apiThrottlesAlarm = new cloudwatch.Alarm(
      this,
      "SkillingApi-Throttles",
      {
        alarmName: "SkillingApi-Throttles",
        alarmDescription: "Skilling API Lambda invocations were throttled.",
        metric: this.apiFunction.metricThrottles({
          period: Duration.seconds(60),
          statistic: "Sum",
        }),
        threshold: 1,
        evaluationPeriods: 3,
        datapointsToAlarm: 2,
        comparisonOperator:
          cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
        treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
      }
    );
    apiThrottlesAlarm.addAlarmAction(snsAction);

    const apiDurationP99Alarm = new cloudwatch.Alarm(
      this,
      "SkillingApi-DurationP99",
      {
        alarmName: "SkillingApi-DurationP99",
        alarmDescription: "Skilling API Lambda p99 duration exceeds 45s.",
        metric: this.apiFunction.metricDuration({
          period: Duration.seconds(60),
          statistic: "p99",
        }),
        threshold: 45_000,
        evaluationPeriods: 3,
        datapointsToAlarm: 2,
        comparisonOperator:
          cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD,
        treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
      }
    );
    apiDurationP99Alarm.addAlarmAction(snsAction);

    const bedrockThrottlesAlarm = new cloudwatch.Alarm(
      this,
      "SkillingBedrock-Throttles",
      {
        alarmName: "SkillingBedrock-Throttles",
        alarmDescription: "Amazon Bedrock throttling exceptions >= 2.",
        metric: new cloudwatch.Metric({
          namespace: "AWS/Bedrock",
          metricName: "InvocationThrottles",
          period: Duration.seconds(60),
          statistic: "Sum",
        }),
        threshold: 2,
        evaluationPeriods: 3,
        datapointsToAlarm: 2,
        comparisonOperator:
          cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
        treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
      }
    );
    bedrockThrottlesAlarm.addAlarmAction(snsAction);

    const bedrockServerErrorsAlarm = new cloudwatch.Alarm(
      this,
      "SkillingBedrock-ServerErrors",
      {
        alarmName: "SkillingBedrock-ServerErrors",
        alarmDescription: "Amazon Bedrock 5xx server errors >= 2.",
        metric: new cloudwatch.Metric({
          namespace: "AWS/Bedrock",
          metricName: "InvocationServerErrors",
          period: Duration.seconds(60),
          statistic: "Sum",
        }),
        threshold: 2,
        evaluationPeriods: 3,
        datapointsToAlarm: 2,
        comparisonOperator:
          cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
        treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
      }
    );
    bedrockServerErrorsAlarm.addAlarmAction(snsAction);

    const bedrockTokenSpikeAlarm = new cloudwatch.Alarm(
      this,
      "SkillingBedrock-TokenSpike",
      {
        alarmName: "SkillingBedrock-TokenSpike",
        alarmDescription:
          "Trips SSM spend circuit breaker when Bedrock output tokens exceed 50,000 in 5 minutes.",
        metric: new cloudwatch.Metric({
          namespace: "AWS/Bedrock",
          metricName: "OutputTokenCount",
          period: Duration.seconds(300),
          statistic: "Sum",
        }),
        threshold: 50_000,
        evaluationPeriods: 1,
        datapointsToAlarm: 1,
        comparisonOperator:
          cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD,
        treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
      }
    );
    bedrockTokenSpikeAlarm.addAlarmAction(snsAction);
    bedrockTokenSpikeAlarm.addAlarmAction(circuitBreakerAction);

    const apiInvokeSpikeAlarm = new cloudwatch.Alarm(
      this,
      "SkillingApi-InvokeSpike",
      {
        alarmName: "SkillingApi-InvokeSpike",
        alarmDescription:
          "Trips SSM spend circuit breaker when Skilling API invocations exceed 300 in 5 minutes.",
        metric: this.apiFunction.metricInvocations({
          period: Duration.seconds(300),
          statistic: "Sum",
        }),
        threshold: 300,
        evaluationPeriods: 1,
        datapointsToAlarm: 1,
        comparisonOperator:
          cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD,
        treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
      }
    );
    apiInvokeSpikeAlarm.addAlarmAction(snsAction);
    apiInvokeSpikeAlarm.addAlarmAction(circuitBreakerAction);

    // CloudWatch Dashboard (1 of 3 Free Dashboards).
    const opsDashboard = new cloudwatch.Dashboard(this, "SkillingOpsDashboard", {
      dashboardName: "SkillingOpsDashboard",
    });
    opsDashboard.addWidgets(
      new cloudwatch.GraphWidget({
        title: "Skilling API Invocations & Errors",
        left: [apiInvocationsMetric, apiErrorsMetric],
        width: 12,
      }),
      new cloudwatch.GraphWidget({
        title: "Skilling API Latency (p50 / p99)",
        left: [
          this.apiFunction.metricDuration({ statistic: "p50" }),
          this.apiFunction.metricDuration({ statistic: "p99" }),
        ],
        width: 12,
      }),
      new cloudwatch.LogQueryWidget({
        title: "Bedrock Prompt Cache Hit Ratio & DSQL OCC Retries",
        logGroupNames: [apiLogGroup.logGroupName],
        width: 24,
        queryLines: [
          "fields @timestamp, event, provider, model, inputTokens, outputTokens, cacheReadInputTokens, cacheWriteInputTokens, dsqlOccRetries",
          'filter event = "llm_usage" or ispresent(dsqlOccRetries)',
          "stats sum(cacheReadInputTokens) as cacheReadTokens, sum(inputTokens) as freshInputTokens, sum(outputTokens) as outputTokens, max(dsqlOccRetries) as maxOccRetries by model",
        ],
      })
    );

    // 2 AWS Budgets ($15 total + $10 Bedrock) with direct EMAIL notifications ($0/mo KMS-free).
    const emailSubscribers: budgets.CfnBudget.SubscriberProperty[] = [
      { subscriptionType: "EMAIL", address: config.alertEmail },
    ];

    new budgets.CfnBudget(this, "SkillingMonthlyTotalBudget", {
      budget: {
        budgetName: "skilling-monthly-total",
        budgetType: "COST",
        timeUnit: "MONTHLY",
        budgetLimit: {
          amount: config.monthlyBudgetUsd,
          unit: "USD",
        },
      },
      notificationsWithSubscribers: [
        {
          notification: {
            notificationType: "ACTUAL",
            comparisonOperator: "GREATER_THAN",
            threshold: 80,
            thresholdType: "PERCENTAGE",
          },
          subscribers: emailSubscribers,
        },
        {
          notification: {
            notificationType: "FORECASTED",
            comparisonOperator: "GREATER_THAN",
            threshold: 100,
            thresholdType: "PERCENTAGE",
          },
          subscribers: emailSubscribers,
        },
      ],
    });

    const bedrockBudgetName = "skilling-bedrock-monthly";
    const bedrockBudget = new budgets.CfnBudget(
      this,
      "SkillingBedrockMonthlyBudget",
      {
        budget: {
          budgetName: bedrockBudgetName,
          budgetType: "COST",
          timeUnit: "MONTHLY",
          budgetLimit: {
            amount: config.bedrockBudgetUsd,
            unit: "USD",
          },
          costFilters: {
            Service: ["Amazon Bedrock"],
          },
        },
        notificationsWithSubscribers: [
          {
            notification: {
              notificationType: "ACTUAL",
              comparisonOperator: "GREATER_THAN",
              threshold: 80,
              thresholdType: "PERCENTAGE",
            },
            subscribers: emailSubscribers,
          },
          {
            notification: {
              notificationType: "FORECASTED",
              comparisonOperator: "GREATER_THAN",
              threshold: 100,
              thresholdType: "PERCENTAGE",
            },
            subscribers: emailSubscribers,
          },
        ],
      }
    );

    // Optional BudgetsAction (1 of 2 free actions): automatically attaches DenyBedrock policy at 100% ACTUAL.
    if (config.enableBudgetKillSwitch) {
      const denyBedrockPolicy = new iam.ManagedPolicy(
        this,
        "SkillingDenyBedrockPolicy",
        {
          description:
            "Emergency deny policy attached by AWS Budgets when monthly Bedrock spend reaches 100%.",
          statements: [
            new iam.PolicyStatement({
              sid: "DenyAllBedrockInference",
              effect: iam.Effect.DENY,
              actions: [
                "bedrock:InvokeModel",
                "bedrock:InvokeModelWithResponseStream",
              ],
              resources: ["*"],
            }),
          ],
        }
      );

      const budgetActionRole = new iam.Role(
        this,
        "SkillingBudgetActionRole",
        {
          assumedBy: new iam.ServicePrincipal("budgets.amazonaws.com", {
            conditions: {
              StringEquals: { "aws:SourceAccount": this.account },
            },
          }),
          inlinePolicies: {
            AttachDenyBedrockPolicyOnlyToApiRole: new iam.PolicyDocument({
              statements: [
                new iam.PolicyStatement({
                  actions: ["iam:AttachRolePolicy", "iam:DetachRolePolicy"],
                  resources: [apiLambdaRole.roleArn],
                  conditions: {
                    ArnEquals: {
                      "iam:PolicyArn": denyBedrockPolicy.managedPolicyArn,
                    },
                  },
                }),
              ],
            }),
          },
        }
      );

      const bedrockBudgetAction = new budgets.CfnBudgetsAction(
        this,
        "SkillingBedrockBudgetKillSwitchAction",
        {
          budgetName: bedrockBudgetName,
          notificationType: "ACTUAL",
          actionType: "APPLY_IAM_POLICY",
          approvalModel: "AUTOMATIC",
          executionRoleArn: budgetActionRole.roleArn,
          actionThreshold: {
            type: "PERCENTAGE",
            value: 100,
          },
          definition: {
            iamActionDefinition: {
              policyArn: denyBedrockPolicy.managedPolicyArn,
              roles: [apiLambdaRole.roleName],
            },
          },
          subscribers: [{ type: "EMAIL", address: config.alertEmail }],
        }
      );
      bedrockBudgetAction.addResourceDependency(bedrockBudget);
    }

    // Free AWS Cost Anomaly Detection (>= $2.00 impact).
    if (config.enableAnomalyDetection) {
      const anomalyMonitor = new ce.CfnAnomalyMonitor(
        this,
        "SkillingServiceAnomalyMonitor",
        {
          monitorName: "SkillingServiceMonitor",
          monitorType: "DIMENSIONAL",
          monitorDimension: "SERVICE",
        }
      );

      new ce.CfnAnomalySubscription(this, "SkillingAnomalySubscription", {
        subscriptionName: "SkillingDailyCostAnomaly",
        frequency: "DAILY",
        monitorArnList: [anomalyMonitor.attrMonitorArn],
        subscribers: [
          {
            type: "EMAIL",
            address: config.alertEmail,
          },
        ],
        thresholdExpression: JSON.stringify({
          Dimensions: {
            Key: "ANOMALY_TOTAL_IMPACT_ABSOLUTE",
            MatchOptions: ["GREATER_THAN_OR_EQUAL"],
            Values: ["2.00"],
          },
        }),
      });
    }

    // Optional Keyless GitHub Actions OIDC roles for PR diff + production deploy.
    if (config.githubRepository) {
      const repo = config.githubRepository;
      const oidcProviderArn = `arn:${this.partition}:iam::${this.account}:oidc-provider/token.actions.githubusercontent.com`;
      const oidcProvider = config.createGithubOidcProvider
        ? new iam.OpenIdConnectProvider(this, "GitHubActionsOidcProvider", {
            url: "https://token.actions.githubusercontent.com",
            clientIds: ["sts.amazonaws.com"],
          })
        : iam.OpenIdConnectProvider.fromOpenIdConnectProviderArn(
            this,
            "GitHubActionsOidcProviderRef",
            oidcProviderArn
          );

      const deployPrincipal = new iam.FederatedPrincipal(
        oidcProvider.openIdConnectProviderArn,
        {
          StringEquals: {
            "token.actions.githubusercontent.com:aud": "sts.amazonaws.com",
            "token.actions.githubusercontent.com:sub": `repo:${repo}:environment:production`,
          },
        },
        "sts:AssumeRoleWithWebIdentity"
      );

      const githubDeployRole = new iam.Role(this, "SkillingGitHubDeployRole", {
        roleName: "SkillingGitHubDeployRole",
        assumedBy: deployPrincipal,
        description:
          "Keyless GitHub OIDC role for production CDK deploys, DSQL migrations, and SPA publishing.",
      });
      const cdkBootstrapRolesPattern = `arn:${this.partition}:iam::${this.account}:role/cdk-hnb659fds-*-role-${this.account}-${this.region}`;
      const spaBucketObjectsArn = `${stateful.spaBucketArn}/*`;
      const cloudfrontDistributionArn = `arn:${this.partition}:cloudfront::${this.account}:distribution/${this.distribution.distributionId}`;

      const deployPolicy = new iam.Policy(this, "SkillingGitHubDeployPolicy", {
        statements: [
          new iam.PolicyStatement({
            sid: "AssumeCdkBootstrapRolesOnly",
            actions: ["sts:AssumeRole"],
            resources: [cdkBootstrapRolesPattern],
          }),
          new iam.PolicyStatement({
            sid: "ReadSkillingStackOutputs",
            actions: ["cloudformation:DescribeStacks"],
            resources: [
              `arn:${this.partition}:cloudformation:${this.region}:${this.account}:stack/${stateful.stackName}/*`,
              `arn:${this.partition}:cloudformation:${this.region}:${this.account}:stack/${this.stackName}/*`,
            ],
          }),
          new iam.PolicyStatement({
            sid: "AuroraDsqlSchemaMigrateAdmin",
            actions: ["dsql:DbConnectAdmin"],
            resources: [stateful.dsqlClusterArn],
          }),
          new iam.PolicyStatement({
            sid: "SpaBucketSyncAndPrune",
            actions: ["s3:ListBucket"],
            resources: [stateful.spaBucketArn],
          }),
          new iam.PolicyStatement({
            sid: "SpaBucketObjectUploadAndPrune",
            actions: ["s3:PutObject", "s3:DeleteObject", "s3:GetObject"],
            resources: [spaBucketObjectsArn],
          }),
          new iam.PolicyStatement({
            sid: "InvalidateCloudFrontIndex",
            actions: ["cloudfront:CreateInvalidation"],
            resources: [cloudfrontDistributionArn],
          }),
        ],
      });
      githubDeployRole.attachInlinePolicy(deployPolicy);

      for (const wildcardResource of [
        cdkBootstrapRolesPattern,
        spaBucketObjectsArn,
      ]) {
        acknowledgeIam5Resource(
          deployPolicy,
          this,
          wildcardResource,
          "Scoped strictly to CDK bootstrap qualifier hnb659fds roles in this account/region and static objects inside SkillingSpaBucket."
        );
      }
      acknowledgeIam5Resource(
        deployPolicy,
        this,
        `arn:${this.partition}:cloudformation:${this.region}:${this.account}:stack/${stateful.stackName}/*`,
        "CloudFormation DescribeStacks requires trailing stack-UUID suffix."
      );
      acknowledgeIam5Resource(
        deployPolicy,
        this,
        `arn:${this.partition}:cloudformation:${this.region}:${this.account}:stack/${this.stackName}/*`,
        "CloudFormation DescribeStacks requires trailing stack-UUID suffix."
      );

      const diffPrincipal = new iam.FederatedPrincipal(
        oidcProvider.openIdConnectProviderArn,
        {
          StringEquals: {
            "token.actions.githubusercontent.com:aud": "sts.amazonaws.com",
          },
          StringLike: {
            "token.actions.githubusercontent.com:sub": `repo:${repo}:*`,
          },
        },
        "sts:AssumeRoleWithWebIdentity"
      );

      const githubDiffRole = new iam.Role(this, "SkillingGitHubDiffRole", {
        roleName: "SkillingGitHubDiffRole",
        assumedBy: diffPrincipal,
        description:
          "Read-only GitHub OIDC role for PR cdk diff and weekly cdk drift verification.",
      });
      const diffPolicy = new iam.Policy(this, "SkillingGitHubDiffPolicy", {
        statements: [
          new iam.PolicyStatement({
            sid: "AssumeCdkLookupRoleOnly",
            actions: ["sts:AssumeRole"],
            resources: [
              `arn:${this.partition}:iam::${this.account}:role/cdk-hnb659fds-lookup-role-${this.account}-${this.region}`,
            ],
          }),
          new iam.PolicyStatement({
            sid: "ReadCdkBootstrapVersion",
            actions: ["ssm:GetParameter"],
            resources: [
              `arn:${this.partition}:ssm:${this.region}:${this.account}:parameter/cdk-bootstrap/hnb659fds/version`,
            ],
          }),
          new iam.PolicyStatement({
            sid: "ReadOnlyCloudFormationDiffAndDrift",
            actions: [
              "cloudformation:DescribeStacks",
              "cloudformation:GetTemplate",
              "cloudformation:DetectStackDrift",
              "cloudformation:DetectStackResourceDrift",
              "cloudformation:DescribeStackDriftDetectionStatus",
              "cloudformation:DescribeStackResourceDrifts",
            ],
            resources: [
              `arn:${this.partition}:cloudformation:${this.region}:${this.account}:stack/${stateful.stackName}/*`,
              `arn:${this.partition}:cloudformation:${this.region}:${this.account}:stack/${this.stackName}/*`,
            ],
          }),
        ],
      });
      githubDiffRole.attachInlinePolicy(diffPolicy);
      acknowledgeIam5Resource(
        diffPolicy,
        this,
        `arn:${this.partition}:cloudformation:${this.region}:${this.account}:stack/${stateful.stackName}/*`,
        "Read-only CloudFormation diff/drift operations require trailing stack-UUID suffix."
      );
      acknowledgeIam5Resource(
        diffPolicy,
        this,
        `arn:${this.partition}:cloudformation:${this.region}:${this.account}:stack/${this.stackName}/*`,
        "Read-only CloudFormation diff/drift operations require trailing stack-UUID suffix."
      );

      new cdk.CfnOutput(this, "GitHubDeployRoleArn", {
        value: githubDeployRole.roleArn,
      });
      new cdk.CfnOutput(this, "GitHubDiffRoleArn", {
        value: githubDiffRole.roleArn,
      });
    }

    // Scoped cdk-nag CloudFront acknowledgments matching PLAN.md §4.4.
    Validations.of(this.distribution).acknowledge({
      id: "AwsSolutions-CFR1",
      reason:
        "Single-user app intentionally permits personal travel access without GeoRestriction; protected by mandatory Cognito TOTP MFA.",
    });
    if (!config.enableWaf) {
      Validations.of(this.distribution).acknowledge({
        id: "AwsSolutions-CFR2",
        reason:
          "AWS WAFv2 is disabled by default (skilling:enableWaf=false) to eliminate $8/mo fixed cost; defended by CloudFront OAC, Cognito JWT gate, per-sub token buckets, SSE mutex, and 5-min spend circuit breaker.",
      });
    }
    if (!config.enableAccessLogs) {
      Validations.of(this.distribution).acknowledge({
        id: "AwsSolutions-CFR3",
        reason:
          "CloudFront access logging is disabled by default (skilling:enableAccessLogs=false) to avoid S3 storage costs; API telemetry logs to 30-day /aws/lambda/skilling-api.",
      });
    }
    if (!config.customDomain) {
      Validations.of(this.distribution).acknowledge({
        id: "AwsSolutions-CFR4",
        reason:
          "Default *.cloudfront.net certificate is used until skilling:customDomain + skilling:hostedZoneId are configured (CloudFormation rejects MinimumProtocolVersion TLSv1.2_2021 on CloudFrontDefaultCertificate).",
      });
    }

    // Scoped IAM5 acknowledgments for backup bucket prefix.
    acknowledgeIam5Resource(
      backupPolicy,
      this,
      backupObjectsArn,
      "Backup export Lambda writes snapshots strictly under SkillingBackupBucket/backups/*.json.gz."
    );

    // Operational Stack Outputs.
    new cdk.CfnOutput(this, "CloudFrontDistributionId", {
      value: this.distribution.distributionId,
    });
    new cdk.CfnOutput(this, "CloudFrontDomainName", {
      value: this.distribution.distributionDomainName,
    });
    new cdk.CfnOutput(this, "AppUrl", {
      value: `https://${config.customDomain ?? this.distribution.distributionDomainName}`,
    });
    new cdk.CfnOutput(this, "ApiFunctionUrl", {
      value: this.apiFunctionUrl.url,
    });
    new cdk.CfnOutput(this, "SkillingApiRoleArn", {
      value: apiLambdaRole.roleArn,
    });
    new cdk.CfnOutput(this, "SkillingBackupRoleArn", {
      value: backupLambdaRole.roleArn,
    });
    new cdk.CfnOutput(this, "BackupExportFunctionName", {
      value: this.backupExportFunction.functionName,
    });
  }
}
