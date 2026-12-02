import * as cdk from "aws-cdk-lib";
import { Aws, Duration, Fn, RemovalPolicy, Stack, Validations } from "aws-cdk-lib";
import * as backup from "aws-cdk-lib/aws-backup";
import * as bedrock from "aws-cdk-lib/aws-bedrock";
import * as cognito from "aws-cdk-lib/aws-cognito";
import * as dsql from "aws-cdk-lib/aws-dsql";
import * as iam from "aws-cdk-lib/aws-iam";
import * as kms from "aws-cdk-lib/aws-kms";
import * as s3 from "aws-cdk-lib/aws-s3";
import type { Construct } from "constructs";
import type { SkillingInfraConfig } from "./config.js";

export interface SkillingStatefulStackProps extends cdk.StackProps {
  readonly config: SkillingInfraConfig;
}

export class SkillingStatefulStack extends Stack {
  public readonly dsqlClusterId: string;
  public readonly dsqlClusterArn: string;
  public readonly dsqlEndpoint: string;
  public readonly userPool: cognito.UserPool;
  public readonly userPoolClient: cognito.UserPoolClient;
  public readonly cognitoDomainPrefix: string;
  public readonly spaBucket: s3.Bucket;
  public readonly spaBucketArn: string;
  public readonly backupBucket: s3.Bucket;
  public readonly backupBucketArn: string;
  public readonly accessLogsBucket?: s3.Bucket;
  public readonly sharedKmsKey?: kms.Key;
  public readonly socraticProfileArn: string;
  public readonly synthesisProfileArn: string;
  public readonly extractionProfileArn: string;

  constructor(
    scope: Construct,
    id: string,
    props: SkillingStatefulStackProps
  ) {
    super(scope, id, {
      ...props,
      terminationProtection: true,
    });

    const { config } = props;

    // Optional customer-managed KMS key ($1.00/mo); omitted by default ($0.00/mo).
    if (config.enableKmsCmk) {
      this.sharedKmsKey = new kms.Key(this, "SkillingKmsKey", {
        description: "Customer-managed KMS key for Skilling data, backups, and alerts.",
        enableKeyRotation: true,
        removalPolicy: RemovalPolicy.RETAIN,
      });

      this.sharedKmsKey.addToResourcePolicy(
        new iam.PolicyStatement({
          sid: "AllowCloudWatchLogsEncryption",
          principals: [
            new iam.ServicePrincipal(`logs.${this.region}.amazonaws.com`),
          ],
          actions: [
            "kms:Encrypt*",
            "kms:Decrypt*",
            "kms:ReEncrypt*",
            "kms:GenerateDataKey*",
            "kms:Describe*",
          ],
          resources: ["*"],
          conditions: {
            ArnLike: {
              "kms:EncryptionContext:aws:logs:arn": `arn:${this.partition}:logs:${this.region}:${this.account}:log-group:/aws/lambda/skilling-*`,
            },
          },
        })
      );

      this.sharedKmsKey.addToResourcePolicy(
        new iam.PolicyStatement({
          sid: "AllowCloudWatchAlarmsPublishToEncryptedSns",
          principals: [new iam.ServicePrincipal("cloudwatch.amazonaws.com")],
          actions: ["kms:Decrypt", "kms:GenerateDataKey*"],
          resources: ["*"],
        })
      );
    }

    // Optional server & CloudFront access logs bucket (off by default to minimize S3 puts).
    if (config.enableAccessLogs) {
      this.accessLogsBucket = new s3.Bucket(this, "SkillingAccessLogsBucket", {
        encryption: s3.BucketEncryption.S3_MANAGED,
        blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
        objectOwnership: s3.ObjectOwnership.BUCKET_OWNER_PREFERRED,
        enforceSSL: true,
        versioned: false,
        removalPolicy: RemovalPolicy.RETAIN,
        lifecycleRules: [
          {
            id: "ExpireAccessLogsAfter90Days",
            expiration: Duration.days(90),
            abortIncompleteMultipartUploadAfter: Duration.days(7),
          },
        ],
      });

      Validations.of(this.accessLogsBucket).acknowledge({
        id: "AwsSolutions-S1",
        reason:
          "SkillingAccessLogsBucket is itself the dedicated target bucket for S3 and CloudFront access logging.",
      });
    }

    // Aurora DSQL Single-Region Multi-AZ cluster ($0 idle, 3-AZ synchronous durability).
    const dsqlCluster = new dsql.CfnCluster(this, "SkillingDsqlCluster", {
      deletionProtectionEnabled: true,
      kmsEncryptionKey: this.sharedKmsKey?.keyArn,
      tags: [{ key: "Project", value: "skilling" }],
    });
    dsqlCluster.applyRemovalPolicy(RemovalPolicy.RETAIN);
    dsqlCluster.overrideLogicalId("SkillingDsqlCluster");

    this.dsqlClusterId = dsqlCluster.attrIdentifier;
    this.dsqlClusterArn = dsqlCluster.attrResourceArn;
    this.dsqlEndpoint = `${dsqlCluster.attrIdentifier}.dsql.${this.region}.on.aws`;

    // Amazon Cognito User Pool (Essentials tier = $0/mo Always-Free up to 10k MAUs, supports RefreshTokenRotation + Managed Login v2).
    this.userPool = new cognito.UserPool(this, "SkillingUserPool", {
      featurePlan: cognito.FeaturePlan.ESSENTIALS,
      selfSignUpEnabled: false,
      signInAliases: { email: true },
      autoVerify: { email: true },
      accountRecovery: cognito.AccountRecovery.EMAIL_ONLY,
      standardAttributes: {
        email: { required: true, mutable: true },
      },
      passwordPolicy: {
        minLength: 12,
        requireLowercase: true,
        requireUppercase: true,
        requireDigits: true,
        requireSymbols: true,
        tempPasswordValidity: Duration.days(7),
      },
      mfa: cognito.Mfa.REQUIRED,
      mfaSecondFactor: { otp: true, sms: false },
      deletionProtection: true,
      removalPolicy: RemovalPolicy.RETAIN,
    });
    const cfnUserPool = this.userPool.node.defaultChild as cognito.CfnUserPool;
    cfnUserPool.overrideLogicalId("SkillingUserPool");

    Validations.of(this.userPool).acknowledge(
      {
        id: "AwsSolutions-COG3",
        reason:
          "Cognito Essentials tier is used intentionally ($0/mo Always-Free up to 10k MAUs vs paid Plus AdvancedSecurityMode); mitigated by AllowAdminCreateUserOnly, mandatory TOTP MFA, 12-char complex password policy, PKCE S256 with token rotation, and 15m tokens.",
      },
      {
        id: "AwsSolutions-COG8",
        reason:
          "Cognito Essentials tier is used intentionally ($0/mo Always-Free up to 10k MAUs vs paid Plus tier); mitigated by AllowAdminCreateUserOnly, mandatory TOTP MFA, 12-char complex password policy, PKCE S256 with token rotation, and 15m tokens.",
      }
    );

    // Stack-ID-derived immutable lowercase hex prefix avoids Cognito reserved-word collisions and physical replacements.
    const rawDomainPrefix = Fn.join("", [
      "skilling-",
      Fn.select(2, Fn.split("/", Aws.STACK_ID)),
    ]);

    const userPoolDomain = new cognito.CfnUserPoolDomain(
      this,
      "SkillingUserPoolDomain",
      {
        domain: rawDomainPrefix,
        userPoolId: this.userPool.userPoolId,
        managedLoginVersion: 2,
      }
    );
    userPoolDomain.overrideLogicalId("SkillingUserPoolDomain");

    this.cognitoDomainPrefix = this.exportValue(rawDomainPrefix, {
      name: `${this.stackName}-CognitoDomainPrefix`,
    });

    const appHost =
      config.customDomain ?? config.cloudfrontDomain ?? "placeholder.cloudfront.net";
    const callbackUrls = [`https://${appHost}/auth/callback`];
    const logoutUrls = [`https://${appHost}/`];

    if (config.allowLocalhostAuthCallback) {
      callbackUrls.push("http://localhost:5173/auth/callback");
      logoutUrls.push("http://localhost:5173/");
    }

    this.userPoolClient = new cognito.UserPoolClient(
      this,
      "SkillingUserPoolClient",
      {
        userPool: this.userPool,
        userPoolClientName: "skilling-spa",
        generateSecret: false,
        preventUserExistenceErrors: true,
        enableTokenRevocation: true,
        accessTokenValidity: Duration.minutes(15),
        idTokenValidity: Duration.minutes(15),
        refreshTokenValidity: Duration.days(7),
        authFlows: { userSrp: true },
        oAuth: {
          flows: {
            authorizationCodeGrant: true,
            implicitCodeGrant: false,
            clientCredentials: false,
          },
          scopes: [cognito.OAuthScope.OPENID, cognito.OAuthScope.EMAIL],
          callbackUrls,
          logoutUrls,
        },
      }
    );

    const cfnClient = this.userPoolClient.node
      .defaultChild as cognito.CfnUserPoolClient;
    // Required when RefreshTokenRotation is ENABLED: ALLOW_REFRESH_TOKEN_AUTH cannot be present.
    cfnClient.explicitAuthFlows = ["ALLOW_USER_SRP_AUTH"];
    cfnClient.refreshTokenRotation = {
      feature: "ENABLED",
      retryGracePeriodSeconds: 30,
    };
    cfnClient.overrideLogicalId("SkillingUserPoolClient");

    const managedLoginBranding = new cognito.CfnManagedLoginBranding(
      this,
      "SkillingManagedLoginBranding",
      {
        userPoolId: this.userPool.userPoolId,
        clientId: this.userPoolClient.userPoolClientId,
        useCognitoProvidedValues: true,
      }
    );
    managedLoginBranding.addResourceDependency(userPoolDomain);
    managedLoginBranding.overrideLogicalId("SkillingManagedLoginBranding");

    // Public SPA static asset bucket (strictly isolated from backup snapshots).
    this.spaBucket = new s3.Bucket(this, "SkillingSpaBucket", {
      encryption: s3.BucketEncryption.S3_MANAGED,
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      objectOwnership: s3.ObjectOwnership.BUCKET_OWNER_ENFORCED,
      enforceSSL: true,
      versioned: false,
      removalPolicy: RemovalPolicy.RETAIN,
      serverAccessLogsBucket: this.accessLogsBucket,
      serverAccessLogsPrefix: this.accessLogsBucket ? "s3-spa/" : undefined,
      lifecycleRules: [
        {
          id: "AbortIncompleteMultipartUploads",
          abortIncompleteMultipartUploadAfter: Duration.days(7),
        },
      ],
    });
    (this.spaBucket.node.defaultChild as s3.CfnBucket).overrideLogicalId(
      "SkillingSpaBucket"
    );

    const distributionSourceArn = config.cloudfrontDistributionId
      ? `arn:${this.partition}:cloudfront::${this.account}:distribution/${config.cloudfrontDistributionId}`
      : `arn:${this.partition}:cloudfront::${this.account}:distribution/*`;

    // Define OAC read policy in StatefulStack to prevent StatefulStack <-> AppStack cyclic references.
    this.spaBucket.addToResourcePolicy(
      new iam.PolicyStatement({
        sid: "AllowCloudFrontServicePrincipalOacRead",
        effect: iam.Effect.ALLOW,
        principals: [new iam.ServicePrincipal("cloudfront.amazonaws.com")],
        actions: ["s3:GetObject"],
        resources: [this.spaBucket.arnForObjects("*")],
        conditions: {
          StringEquals: {
            "AWS:SourceAccount": this.account,
            ...(config.cloudfrontDistributionId
              ? { "AWS:SourceArn": distributionSourceArn }
              : {}),
          },
          ...(config.cloudfrontDistributionId
            ? {}
            : { ArnLike: { "AWS:SourceArn": distributionSourceArn } }),
        },
      })
    );

    // Private DR backup bucket (zero CloudFront OAC, 90d expiry on backups/).
    this.backupBucket = new s3.Bucket(this, "SkillingBackupBucket", {
      encryption: this.sharedKmsKey
        ? s3.BucketEncryption.KMS
        : s3.BucketEncryption.S3_MANAGED,
      encryptionKey: this.sharedKmsKey,
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      objectOwnership: s3.ObjectOwnership.BUCKET_OWNER_ENFORCED,
      enforceSSL: true,
      versioned: false,
      removalPolicy: RemovalPolicy.RETAIN,
      serverAccessLogsBucket: this.accessLogsBucket,
      serverAccessLogsPrefix: this.accessLogsBucket
        ? "s3-backup/"
        : undefined,
      lifecycleRules: [
        {
          id: "ExpireBackupsAfter90Days",
          prefix: "backups/",
          expiration: Duration.days(90),
          abortIncompleteMultipartUploadAfter: Duration.days(7),
        },
        {
          id: "AbortIncompleteMultipartUploads",
          abortIncompleteMultipartUploadAfter: Duration.days(7),
        },
      ],
    });
    (this.backupBucket.node.defaultChild as s3.CfnBucket).overrideLogicalId(
      "SkillingBackupBucket"
    );

    if (!config.enableAccessLogs) {
      Validations.of(this.spaBucket).acknowledge({
        id: "AwsSolutions-S1",
        reason:
          "Static SPA bucket server access logging is disabled by default (skilling:enableAccessLogs=false) to avoid S3 log storage costs; runtime requests are logged via /aws/lambda/skilling-api and CloudTrail management events.",
      });
      Validations.of(this.backupBucket).acknowledge({
        id: "AwsSolutions-S1",
        reason:
          "Private backup bucket server access logging is disabled by default (skilling:enableAccessLogs=false); backup exports log to /aws/lambda/skilling-backup.",
      });
    }

    // Three tagged Bedrock Application Inference Profiles copying from regional us.* system profiles.
    // Application inference profiles cannot change their source model in place (replacement + exported ARN),
    // so each model migration ships as a new versioned profile. v1 profiles ("skilling-socratic",
    // "skilling-synthesis") and v2 extraction ("skilling-extraction-v2") targeted Sonnet 4.6 before moving
    // all tasks to Amazon Ergo 1.0 (us.amazon.ergo-1.0).
    const socraticProfile = new bedrock.CfnApplicationInferenceProfile(
      this,
      "SkillingSocraticV2Profile",
      {
        inferenceProfileName: "skilling-socratic-v2",
        description:
          "Cost-tagged Bedrock inference profile v2 for interactive Skilling Socratic tutoring with Amazon Ergo 1.0.",
        modelSource: {
          copyFrom: `arn:${this.partition}:bedrock:${this.region}:${this.account}:inference-profile/${config.bedrockSocraticModel}`,
        },
        tags: [
          { key: "Project", value: "skilling" },
          { key: "Feature", value: "socratic" },
        ],
      }
    );
    socraticProfile.overrideLogicalId("SkillingSocraticV2Profile");
    this.socraticProfileArn = socraticProfile.attrInferenceProfileArn;

    const synthesisProfile = new bedrock.CfnApplicationInferenceProfile(
      this,
      "SkillingSynthesisV2Profile",
      {
        inferenceProfileName: "skilling-synthesis-v2",
        description:
          "Cost-tagged Bedrock inference profile v2 for Skilling knowledgebase article synthesis with Amazon Ergo 1.0.",
        modelSource: {
          copyFrom: `arn:${this.partition}:bedrock:${this.region}:${this.account}:inference-profile/${config.bedrockSynthesisModel}`,
        },
        tags: [
          { key: "Project", value: "skilling" },
          { key: "Feature", value: "synthesis" },
        ],
      }
    );
    synthesisProfile.overrideLogicalId("SkillingSynthesisV2Profile");
    this.synthesisProfileArn = synthesisProfile.attrInferenceProfileArn;

    const extractionProfile = new bedrock.CfnApplicationInferenceProfile(
      this,
      "SkillingExtractionV3Profile",
      {
        inferenceProfileName: "skilling-extraction-v3",
        description:
          "Cost-tagged Bedrock inference profile v3 for Skilling session flashcard extraction with Amazon Ergo 1.0.",
        modelSource: {
          copyFrom: `arn:${this.partition}:bedrock:${this.region}:${this.account}:inference-profile/${config.bedrockExtractionModel}`,
        },
        tags: [
          { key: "Project", value: "skilling" },
          { key: "Feature", value: "extraction" },
        ],
      }
    );
    extractionProfile.overrideLogicalId("SkillingExtractionV3Profile");
    this.extractionProfileArn = extractionProfile.attrInferenceProfileArn;

    // Optional managed AWS Backup plan for Aurora DSQL recovery points (disabled by default).
    if (config.enableAwsBackup) {
      const backupVault = new backup.BackupVault(this, "SkillingBackupVault", {
        encryptionKey: this.sharedKmsKey,
        removalPolicy: RemovalPolicy.RETAIN,
      });

      const dsqlBackupPlan = backup.BackupPlan.daily35DayRetention(
        this,
        "SkillingDsqlBackupPlan",
        backupVault
      );

      const awsBackupRole = new iam.Role(this, "SkillingAwsBackupServiceRole", {
        assumedBy: new iam.ServicePrincipal("backup.amazonaws.com", {
          conditions: {
            StringEquals: { "aws:SourceAccount": this.account },
          },
        }),
        inlinePolicies: {
          DsqlBackupPermissions: new iam.PolicyDocument({
            statements: [
              new iam.PolicyStatement({
                actions: [
                  "dsql:GetCluster",
                  "dsql:ListClusters",
                  "dsql:StartBackupJob",
                  "dsql:GetBackupJob",
                  "dsql:TagResource",
                ],
                resources: [this.dsqlClusterArn],
              }),
            ],
          }),
        },
      });

      dsqlBackupPlan.addSelection("SkillingDsqlBackupSelection", {
        resources: [backup.BackupResource.fromArn(this.dsqlClusterArn)],
        role: awsBackupRole,
      });

      Validations.of(awsBackupRole).acknowledge({
        id: "AwsSolutions-IAM4[Policy::arn:<AWS::Partition>:iam::aws:policy/service-role/AWSBackupServiceRolePolicyForBackup]",
        reason:
          "CDK's BackupSelection L2 construct automatically attaches AWSBackupServiceRolePolicyForBackup to the service role used by AWS Backup for scheduled DSQL snapshots.",
      });
    }

    // Stack outputs consumed by deploy workflows and operator scripts.
    this.spaBucketArn = this.exportValue(this.spaBucket.bucketArn, {
      name: `${this.stackName}-SpaBucketArn`,
    });
    this.backupBucketArn = this.exportValue(this.backupBucket.bucketArn, {
      name: `${this.stackName}-BackupBucketArn`,
    });

    new cdk.CfnOutput(this, "DsqlClusterId", { value: this.dsqlClusterId });
    new cdk.CfnOutput(this, "DsqlClusterArn", { value: this.dsqlClusterArn });
    new cdk.CfnOutput(this, "DsqlClusterEndpoint", { value: this.dsqlEndpoint });
    new cdk.CfnOutput(this, "CognitoUserPoolId", {
      value: this.userPool.userPoolId,
    });
    new cdk.CfnOutput(this, "CognitoClientId", {
      value: this.userPoolClient.userPoolClientId,
    });
    new cdk.CfnOutput(this, "CognitoAuthDomain", {
      value: `${rawDomainPrefix}.auth.${this.region}.amazoncognito.com`,
    });
    new cdk.CfnOutput(this, "SpaBucketName", {
      value: this.spaBucket.bucketName,
    });
    new cdk.CfnOutput(this, "BackupBucketName", {
      value: this.backupBucket.bucketName,
    });
    new cdk.CfnOutput(this, "SocraticProfileArn", {
      value: this.socraticProfileArn,
    });
    new cdk.CfnOutput(this, "SynthesisProfileArn", {
      value: this.synthesisProfileArn,
    });
    new cdk.CfnOutput(this, "ExtractionProfileArn", {
      value: this.extractionProfileArn,
    });
  }
}
