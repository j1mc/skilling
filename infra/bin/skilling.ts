import * as cdk from "aws-cdk-lib";
import { Validations } from "aws-cdk-lib";
import { AwsSolutionsChecks } from "cdk-nag";
import { SkillingAppStack } from "../lib/appStack.js";
import { resolveSkillingConfig } from "../lib/config.js";
import { SkillingStatefulStack } from "../lib/statefulStack.js";

const app = new cdk.App();
const config = resolveSkillingConfig(app);

const env: cdk.Environment = {
  account: process.env.CDK_DEFAULT_ACCOUNT,
  region: config.region,
};

const stateful = new SkillingStatefulStack(app, "SkillingStatefulStack", {
  env,
  config,
  description:
    "Skilling stateful resources: Aurora DSQL, Cognito Lite PKCE + MFA, SPA & Backup S3 buckets, and tagged Bedrock inference profiles.",
});

new SkillingAppStack(app, "SkillingAppStack", {
  env,
  config,
  stateful,
  description:
    "Skilling stateless compute, CloudFront OAC streaming edge, CloudWatch spend circuit breakers, and AWS Budgets.",
});

Validations.of(app).addPlugins(
  new AwsSolutionsChecks(app, {
    verbose: true,
    writeSuppressionsToCloudFormation: true,
  })
);
