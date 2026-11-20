import { PutParameterCommand, SSMClient } from "@aws-sdk/client-ssm";
import { NodeHttpHandler } from "@smithy/node-http-handler";

export interface CircuitBreakerSsmClientLike {
  send(command: PutParameterCommand): Promise<unknown>;
}

const DEFAULT_CIRCUIT_PARAM = "/skilling/prod/runtime/circuit-open";

let defaultSsmClient: SSMClient | null = null;
let overrideSsmClient: CircuitBreakerSsmClientLike | null = null;

function resolveRegion(env: NodeJS.ProcessEnv): string {
  return (
    env.AWS_REGION?.trim() ||
    env.AWS_DEFAULT_REGION?.trim() ||
    "us-east-1"
  );
}

function getSsmClient(env: NodeJS.ProcessEnv): CircuitBreakerSsmClientLike {
  if (overrideSsmClient) {
    return overrideSsmClient;
  }
  if (!defaultSsmClient) {
    defaultSsmClient = new SSMClient({
      region: resolveRegion(env),
      maxAttempts: 3,
      requestHandler: new NodeHttpHandler({
        httpsAgent: { keepAlive: true },
      }),
    });
  }
  return defaultSsmClient;
}

export function setCircuitBreakerSsmClientForTests(
  client: CircuitBreakerSsmClientLike | null
): void {
  overrideSsmClient = client;
}

export interface CircuitBreakerResult {
  ok: true;
  parameter: string;
  circuitOpen: true;
}

export async function tripSpendCircuitBreaker(
  env: NodeJS.ProcessEnv = process.env
): Promise<CircuitBreakerResult> {
  const paramName =
    env.SSM_CIRCUIT_BREAKER_PARAM?.trim() || DEFAULT_CIRCUIT_PARAM;

  const client = getSsmClient(env);
  await client.send(
    new PutParameterCommand({
      Name: paramName,
      Type: "String",
      Value: "true",
      Overwrite: true,
    })
  );

  console.warn(
    JSON.stringify({
      level: "warn",
      event: "spend_circuit_breaker_tripped",
      parameter: paramName,
    })
  );

  return {
    ok: true,
    parameter: paramName,
    circuitOpen: true,
  };
}

export async function handler(_event?: unknown): Promise<CircuitBreakerResult> {
  return tripSpendCircuitBreaker(process.env);
}
