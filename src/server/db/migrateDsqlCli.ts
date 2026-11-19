import { DsqlSigner } from "@aws-sdk/dsql-signer";
import { Client } from "pg";
import { ensureAppRuntimeRoles, runDsqlMigrations } from "./dsqlMigrations.js";

async function main(): Promise<void> {
  const endpoint = process.env.DSQL_CLUSTER_ENDPOINT?.trim();
  if (!endpoint) {
    throw new Error("DSQL_CLUSTER_ENDPOINT environment variable is required.");
  }
  const region =
    process.env.AWS_REGION?.trim() ??
    process.env.AWS_DEFAULT_REGION?.trim() ??
    "us-east-1";

  const signer = new DsqlSigner({
    hostname: endpoint,
    region,
    expiresIn: 900,
  });

  const password = await signer.getDbConnectAdminAuthToken();
  const client = new Client({
    host: endpoint,
    port: 5432,
    database: "postgres",
    user: "admin",
    password,
    ssl: { rejectUnauthorized: true },
  });

  await client.connect();
  try {
    const applied = await runDsqlMigrations(client);
    await ensureAppRuntimeRoles(client, {
      apiRoleArn: process.env.SKILLING_API_ROLE_ARN,
      backupRoleArn: process.env.SKILLING_BACKUP_ROLE_ARN,
    });
    console.log(
      JSON.stringify({
        ok: true,
        appliedCount: applied.length,
        applied,
      })
    );
  } finally {
    await client.end();
  }
}

const isEntrypoint =
  process.argv[1] !== undefined &&
  import.meta.url.endsWith(process.argv[1].replace(/\\/g, "/"));

if (isEntrypoint) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
