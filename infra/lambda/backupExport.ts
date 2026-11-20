import { PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { NodeHttpHandler } from "@smithy/node-http-handler";
import { createDataStore } from "../../src/server/db/dataStore.js";
import { serializeSnapshotGz } from "../../src/server/db/snapshot.js";
import type { DataStore } from "../../src/server/db/types.js";

export interface BackupS3ClientLike {
  send(command: PutObjectCommand): Promise<unknown>;
}

let defaultS3Client: S3Client | null = null;
let overrideS3Client: BackupS3ClientLike | null = null;
let overrideStoreFactory:
  | ((env: NodeJS.ProcessEnv) => Promise<DataStore>)
  | null = null;

function resolveRegion(env: NodeJS.ProcessEnv): string {
  return (
    env.AWS_REGION?.trim() ||
    env.AWS_DEFAULT_REGION?.trim() ||
    "us-east-1"
  );
}

function getS3Client(env: NodeJS.ProcessEnv): BackupS3ClientLike {
  if (overrideS3Client) {
    return overrideS3Client;
  }
  if (!defaultS3Client) {
    defaultS3Client = new S3Client({
      region: resolveRegion(env),
      maxAttempts: 3,
      requestHandler: new NodeHttpHandler({
        httpsAgent: { keepAlive: true },
      }),
    });
  }
  return defaultS3Client;
}

export function setBackupS3ClientForTests(
  client: BackupS3ClientLike | null
): void {
  overrideS3Client = client;
}

export function setBackupStoreFactoryForTests(
  factory: ((env: NodeJS.ProcessEnv) => Promise<DataStore>) | null
): void {
  overrideStoreFactory = factory;
}

export interface BackupExportResult {
  ok: true;
  bucket: string;
  key: string;
  bytes: number;
  topics: number;
}

export async function runBackupExport(options?: {
  now?: Date;
  env?: NodeJS.ProcessEnv;
}): Promise<BackupExportResult> {
  const env = options?.env ?? process.env;
  const bucketName = env.BACKUP_BUCKET_NAME?.trim();
  if (!bucketName) {
    throw new Error("BACKUP_BUCKET_NAME environment variable is required.");
  }

  const now = options?.now ?? new Date();
  const dateStamp = now.toISOString().slice(0, 10);
  const key = `backups/skilling-${dateStamp}.json.gz`;

  const store = overrideStoreFactory
    ? await overrideStoreFactory(env)
    : await createDataStore(env);

  try {
    const snapshot = await store.exportSnapshot();
    const body = serializeSnapshotGz(snapshot);
    const client = getS3Client(env);

    await client.send(
      new PutObjectCommand({
        Bucket: bucketName,
        Key: key,
        Body: body,
        ContentType: "application/gzip",
        ServerSideEncryption: "AES256",
      })
    );

    console.info(
      JSON.stringify({
        level: "info",
        event: "backup_snapshot_exported",
        bucket: bucketName,
        key,
        bytes: body.byteLength,
        topics: snapshot.topics.length,
      })
    );

    return {
      ok: true,
      bucket: bucketName,
      key,
      bytes: body.byteLength,
      topics: snapshot.topics.length,
    };
  } finally {
    await store.close();
  }
}

export async function handler(_event?: unknown): Promise<BackupExportResult> {
  return runBackupExport();
}
