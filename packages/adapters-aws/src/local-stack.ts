import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { S3Client } from '@aws-sdk/client-s3';
import { SQSClient } from '@aws-sdk/client-sqs';
import {
  CronScheduleStore,
  EnvFileSecretStore,
  type Logger,
  MemoryMailer,
  parseAdapterEnv,
  StaticTokenVerifier,
  SystemClock,
  silentLogger,
} from '@spur/adapters-local';
import { BlobConfigSnapshots } from '@spur/config-compiler';
import { SpurError } from '@spur/domain';
import type { AdapterSet, Clock } from '@spur/ports';
import { createQuickJsRuntime } from '@spur/script-runtime';
import type { TrackingChangeRecord } from '@spur/search';
import { z } from 'zod';
import { awsErrorInfo } from './aws-errors.ts';
import { bootstrapTrackingTable } from './bootstrap.ts';
import { createDocumentClient, createDynamoTrackingStore } from './dynamo-item-table.ts';
import { bootstrapBucket, bootstrapQueues } from './local-bootstrap.ts';
import { S3BlobStore } from './s3-blob-store.ts';
import { bootstrapSearchIndex, OpenSearchIndex, openSearchTransport } from './search-opensearch.ts';
import { type QueueUrls, SqsJobConsumer, SqsJobQueue } from './sqs-queue.ts';

/**
 * Attempts per DynamoDB call. With the 4,500 ms cap on the request timeout, a hung call rejects
 * before the script runtime's 10 s bound on a host read (Q-248).
 */
const DYNAMODB_ATTEMPTS = 2;
const DYNAMODB_MAX_TIMEOUT_MS = 4_500;

const httpUrl = z.url({ protocol: /^https?$/ });

/** Environment of the `local` adapter set; the defaults match docker/compose.yaml. */
export const localStackEnvSchema = z.object({
  SPUR_AWS_REGION: z.string().min(1).default('us-east-1'),
  SPUR_AWS_ACCESS_KEY_ID: z.string().min(1).default('devonlyaccesskey'),
  SPUR_AWS_SECRET_ACCESS_KEY: z.string().min(1).default('dev-only-secret-key'),
  SPUR_S3_ENDPOINT: httpUrl.default('http://127.0.0.1:7070'),
  SPUR_S3_BUCKET: z.string().min(3).max(63).default('spur-local-payloads'),
  SPUR_S3_FORCE_PATH_STYLE: z.stringbool().default(true),
  SPUR_SQS_ENDPOINT: httpUrl.default('http://127.0.0.1:9324'),
  SPUR_SQS_INGEST_URL: httpUrl.optional(),
  SPUR_SQS_PROCESS_URL: httpUrl.optional(),
  SPUR_SQS_FLUSH_URL: httpUrl.optional(),
  SPUR_SQS_DELIVER_URL: httpUrl.optional(),
  SPUR_SQS_LARGE_URL: httpUrl.optional(),
  SPUR_SQS_WEBHOOK_URL: httpUrl.optional(),
  SPUR_SQS_WAIT_SECONDS: z.coerce.number().int().min(1).max(20).default(20),
  SPUR_DYNAMODB_ENDPOINT: httpUrl.default('http://127.0.0.1:8000'),
  SPUR_DYNAMODB_TABLE: z.string().min(3).max(255).default('spur-local-tracking'),
  SPUR_DYNAMODB_TIMEOUT_MS: z.coerce
    .number()
    .int()
    .positive()
    .max(DYNAMODB_MAX_TIMEOUT_MS)
    .default(3_000),
  SPUR_OPENSEARCH_URL: httpUrl.default('http://127.0.0.1:9200'),
});
export type LocalStackEnv = z.infer<typeof localStackEnvSchema>;

export function parseLocalStackEnv(env: Record<string, string | undefined>): LocalStackEnv {
  const parsed = localStackEnvSchema.safeParse(env);
  if (parsed.success) return parsed.data;
  // Paths and messages only: an env value can be a secret.
  const problems = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`);
  throw new SpurError('CONFIG_INVALID', `Invalid local stack environment: ${problems.join('; ')}`, {
    details: { problems },
  });
}

/** Queue URLs from the environment; the default is the compose queue `spur-local-<queue>`. */
export function localQueueUrls(env: LocalStackEnv): QueueUrls {
  const url = (queue: string) =>
    new URL(`/000000000000/spur-local-${queue}`, env.SPUR_SQS_ENDPOINT).href;
  return {
    ingest: env.SPUR_SQS_INGEST_URL ?? url('ingest'),
    process: env.SPUR_SQS_PROCESS_URL ?? url('process'),
    flush: env.SPUR_SQS_FLUSH_URL ?? url('flush'),
    deliver: env.SPUR_SQS_DELIVER_URL ?? url('deliver'),
    large: env.SPUR_SQS_LARGE_URL ?? url('large'),
    webhook: env.SPUR_SQS_WEBHOOK_URL ?? url('webhook'),
  };
}

const shared = (env: LocalStackEnv) => ({
  region: env.SPUR_AWS_REGION,
  credentials: {
    accessKeyId: env.SPUR_AWS_ACCESS_KEY_ID,
    secretAccessKey: env.SPUR_AWS_SECRET_ACCESS_KEY,
  },
});

/** Without `throwOnRequestTimeout` the SDK only logs a warning when a request times out. */
const timeouts = (requestTimeout: number) => ({
  connectionTimeout: Math.min(requestTimeout, 2_000),
  requestTimeout,
  socketTimeout: requestTimeout,
  throwOnRequestTimeout: true,
});

export function createLocalS3Client(env: LocalStackEnv): S3Client {
  return new S3Client({
    ...shared(env),
    endpoint: env.SPUR_S3_ENDPOINT,
    forcePathStyle: env.SPUR_S3_FORCE_PATH_STYLE,
    requestHandler: timeouts(30_000),
    // S3BlobStore keeps its own SHA-256; the SDK's default checksums would also end up in
    // presigned URLs, and S3-compatible servers do not all accept them.
    requestChecksumCalculation: 'WHEN_REQUIRED',
    responseChecksumValidation: 'WHEN_REQUIRED',
  });
}

export function createLocalSqsClient(env: LocalStackEnv): SQSClient {
  return new SQSClient({
    ...shared(env),
    endpoint: env.SPUR_SQS_ENDPOINT,
    // Above the longest long poll, 20 s.
    requestHandler: timeouts(30_000),
  });
}

export function createLocalDynamoClient(env: LocalStackEnv): DynamoDBClient {
  return new DynamoDBClient({
    ...shared(env),
    endpoint: env.SPUR_DYNAMODB_ENDPOINT,
    maxAttempts: DYNAMODB_ATTEMPTS,
    requestHandler: timeouts(env.SPUR_DYNAMODB_TIMEOUT_MS),
  });
}

export interface LocalStackAdapterSet extends AdapterSet {
  /** Stops the schedules and closes the clients. Stop the consumer first. */
  close(): Promise<void>;
}

export interface LocalStackOptions {
  logger?: Logger;
  /** How long each service has to answer at start. Default 30 s. */
  startTimeoutMs?: number;
  /**
   * Receives the changes of the set's own tracking store, awaited after each write (section 4
   * local topology: the local tracking adapter hands its changes to the indexer in-process). It is
   * called only for writes made after the set is returned; building the set makes no tracking
   * change, so it may close over an indexer built from the set's `search` and `clock` afterwards.
   * Without it the store reads no old images.
   */
  onTrackingChange?: (records: TrackingChangeRecord[]) => void | Promise<void>;
  /**
   * The set's `Clock` (REQ-CON-006), which the tracking store and every other adapter that reads
   * the time uses. Default the system clock. Only in-process callers (tests, the holdout runner)
   * set it; no environment variable does (CR-037 decision point 2).
   */
  clock?: Clock;
}

interface ServiceCheck {
  service: string;
  variable: keyof LocalStackEnv;
  start: () => Promise<unknown>;
}

async function withTimeout(run: () => Promise<unknown>, ms: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(Object.assign(new Error('timeout'), { name: 'TimeoutError' })),
      ms,
    );
  });
  try {
    await Promise.race([run(), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

function startFailure(error: unknown): string {
  if (error instanceof SpurError) {
    const { errorName, statusCode } = error.details ?? {};
    return `${error.message} (${errorName ?? error.code}, HTTP ${statusCode ?? 'none'})`;
  }
  const { name, status } = awsErrorInfo(error);
  return status === undefined ? name : `${name} (HTTP ${status})`;
}

/** Contacts every service, then fails once naming all that did not start (REQ-ARC-002). */
async function startServices(
  env: LocalStackEnv,
  checks: ServiceCheck[],
  timeoutMs: number,
): Promise<void> {
  const results = await Promise.allSettled(checks.map((c) => withTimeout(c.start, timeoutMs)));
  const problems = results.flatMap((result, i) => {
    const check = checks[i];
    if (result.status === 'fulfilled' || check === undefined) return [];
    const { origin } = new URL(String(env[check.variable]));
    return [`${check.service} at ${origin} (${check.variable}): ${startFailure(result.reason)}`];
  });
  if (problems.length > 0) {
    throw new SpurError(
      'INTERNAL',
      `SPUR_RUNTIME=local could not start: ${problems.join('; ')}. Is the stack up (pnpm stack:up)?`,
      { details: { problems } },
    );
  }
}

/**
 * The `local` adapter set (REQ-ARC-002) against the Docker Compose stack. It lives here, not in
 * `createAdapters`, because AWS SDK imports may not leave this package. For development only: it
 * creates the tracking table, bucket, queues and search template when they are absent.
 * `options.onTrackingChange` receives the changes of the set's tracking store, which its
 * `configSnapshots` also write through; no tracking change is made while the set is built.
 */
export async function createLocalStackAdapters(
  source: Record<string, string | undefined>,
  options: LocalStackOptions = {},
): Promise<LocalStackAdapterSet> {
  const env = parseLocalStackEnv(source);
  const common = parseAdapterEnv(source);
  const logger = options.logger ?? silentLogger;
  const clock = options.clock ?? new SystemClock();
  const queueUrls = localQueueUrls(env);
  const s3 = createLocalS3Client(env);
  const sqs = createLocalSqsClient(env);
  const dynamo = createLocalDynamoClient(env);
  const transport = openSearchTransport(env.SPUR_OPENSEARCH_URL);
  const destroy = (): void => {
    for (const client of [s3, sqs, dynamo]) client.destroy();
  };

  const checks: ServiceCheck[] = [
    {
      service: 'DynamoDB Local',
      variable: 'SPUR_DYNAMODB_ENDPOINT',
      start: () => bootstrapTrackingTable(dynamo, env.SPUR_DYNAMODB_TABLE),
    },
    {
      service: 'S3',
      variable: 'SPUR_S3_ENDPOINT',
      start: () => bootstrapBucket(s3, env.SPUR_S3_BUCKET),
    },
    {
      service: 'SQS (ElasticMQ)',
      variable: 'SPUR_SQS_ENDPOINT',
      start: () =>
        bootstrapQueues(sqs, queueUrls, {
          visibilityTimeoutSeconds: common.SPUR_QUEUE_VISIBILITY_SECONDS,
        }),
    },
    {
      service: 'OpenSearch',
      variable: 'SPUR_OPENSEARCH_URL',
      start: () => bootstrapSearchIndex(transport, { replicas: 0 }),
    },
  ];
  try {
    await startServices(env, checks, options.startTimeoutMs ?? 30_000);
  } catch (error) {
    destroy();
    throw error;
  }

  const blobs = new S3BlobStore({ client: s3, bucket: env.SPUR_S3_BUCKET });
  const queue = new SqsJobQueue({ client: sqs, queueUrls });
  const tracking = createDynamoTrackingStore({
    tableName: env.SPUR_DYNAMODB_TABLE,
    client: createDocumentClient(dynamo),
    clock,
    ...(options.onTrackingChange === undefined ? {} : { onChange: options.onTrackingChange }),
  });
  // Only an injected clock drives the schedules; without one node-cron keeps firing on wall time.
  const schedules = new CronScheduleStore({
    queue,
    logger,
    ...(options.clock === undefined ? {} : { clock: options.clock }),
  });
  return {
    blobs,
    queue,
    consumer: new SqsJobConsumer({
      client: sqs,
      queueUrls,
      waitTimeSeconds: env.SPUR_SQS_WAIT_SECONDS,
      logger,
    }),
    tracking,
    // Refresh on write, so the console sees an artifact as soon as it is indexed.
    search: new OpenSearchIndex({ transport, refresh: true }),
    // Shared through S3 and DynamoDB, so the worker sees what the API publishes.
    configSnapshots: new BlobConfigSnapshots({ blobs, tracking }),
    schedules,
    secrets: new EnvFileSecretStore({ path: common.SPUR_SECRETS_FILE, logger }),
    clock,
    mailer: new MemoryMailer(),
    tokens: new StaticTokenVerifier(common.SPUR_STATIC_TOKENS),
    scripts: createQuickJsRuntime(),
    async close() {
      await schedules.close();
      destroy();
    },
  };
}
