import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { S3Client } from '@aws-sdk/client-s3';
import { SchedulerClient } from '@aws-sdk/client-scheduler';
import { SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import { SESv2Client } from '@aws-sdk/client-sesv2';
import { SQSClient } from '@aws-sdk/client-sqs';
import { type Logger, OidcTokenVerifier, SystemClock, silentLogger } from '@spur/adapters-local';
import { destinationPolicySchema } from '@spur/channels';
import { BlobConfigSnapshots } from '@spur/config-compiler';
import { type PresignPutMetaLike, presignPutHeaders, SpurError } from '@spur/domain';
import type { AdapterSet, Clock, TokenVerifier } from '@spur/ports';
import { createQuickJsRuntime } from '@spur/script-runtime';
import { z } from 'zod';
import { createDocumentClient, createDynamoTrackingStore } from './dynamo-item-table.ts';
import { EventBridgeScheduleStore } from './eventbridge-schedule-store.ts';
import { retentionTagHeaders, S3BlobStore } from './s3-blob-store.ts';
import {
  OpenSearchIndex,
  openSearchTransport,
  type SigV4Credentials,
} from './search-opensearch.ts';
import { SecretsManagerSecretStore } from './secrets-manager-secret-store.ts';
import { SesMailer } from './ses-mailer.ts';
import { SqsJobConsumer, SqsJobQueue } from './sqs-queue.ts';

/** Attempts per DynamoDB call and the cap on its timeout, as in the `local` set (Q-248). */
const DYNAMODB_ATTEMPTS = 2;
const DYNAMODB_MAX_TIMEOUT_MS = 4_500;

const httpsUrl = z.url({ protocol: /^https$/, error: 'Must be an https URL' });
const region = z.string().regex(/^[a-z]{2}(-[a-z]+)+-\d+$/, 'Not an AWS region');
const bucket = z
  .string()
  .min(3)
  .max(63)
  .regex(/^[a-z0-9][a-z0-9.-]*[a-z0-9]$/, 'Not a bucket name');
const arn = z.string().regex(/^arn:aws[a-z-]*:[a-z0-9-]+:/, 'Not an ARN');

/** A comma-separated list, trimmed, empty entries dropped (as the API reads its lists). */
const commaList = (v: string | undefined) =>
  (v ?? '')
    .split(',')
    .map((a) => a.trim())
    .filter((a) => a !== '');

/**
 * Environment of the `aws` adapter set (WP-604b deliverable 1, REQ-CON-003). It has no endpoint
 * and no access key variable: every client uses the AWS endpoints and the default credential
 * chain (the function's role). WP-602 and WP-602b set these on each function.
 */
export const awsAdapterEnvSchema = z.object({
  SPUR_AWS_REGION: region,
  /** The payload bucket (section 7 layout). */
  SPUR_S3_BUCKET: bucket,
  /**
   * WP-844: true when the deployment has a Transfer Family server, set by CDK only then. Unset or
   * false, `as2` channels are refused with CONFIG_INVALID and Transfer Family is never called.
   */
  SPUR_TRANSFER_ENABLED: z.stringbool().default(false),
  /** Retention tags on puts and presigned PUTs (Q-703); on unless set to false. */
  SPUR_S3_RETENTION_TAGS: z.stringbool().default(true),
  /**
   * The deployment's other buckets, comma-separated; with the payload bucket, the buckets an `s3`
   * channel may never name (Q-704).
   */
  SPUR_DEPLOYMENT_BUCKETS: z.string().optional().transform(commaList).pipe(z.array(bucket)),
  SPUR_SQS_INGEST_URL: httpsUrl,
  SPUR_SQS_PROCESS_URL: httpsUrl,
  SPUR_SQS_FLUSH_URL: httpsUrl,
  SPUR_SQS_DELIVER_URL: httpsUrl,
  /** The `large` queue (CR-044); optional until WP-709b deploys it. Q-800 */
  SPUR_SQS_LARGE_URL: httpsUrl.optional(),
  /** The `webhook` queue (CR-092); optional until WP-813 deploys it. */
  SPUR_SQS_WEBHOOK_URL: httpsUrl.optional(),
  /** The `ingest` queue each poll schedule sends its tick to. */
  SPUR_SQS_INGEST_ARN: arn,
  SPUR_SQS_WAIT_SECONDS: z.coerce.number().int().min(1).max(20).default(20),
  SPUR_DYNAMODB_TABLE: z.string().min(3).max(255),
  SPUR_DYNAMODB_TIMEOUT_MS: z.coerce
    .number()
    .int()
    .positive()
    .max(DYNAMODB_MAX_TIMEOUT_MS)
    .default(3_000),
  /** The OpenSearch domain endpoint; every request is SigV4-signed (ADR-005). */
  SPUR_OPENSEARCH_URL: httpsUrl,
  /** Secret name prefix of channel secrets, for example `spur/test/channels/` (Q-715). */
  SPUR_SECRETS_PREFIX: z
    .string()
    .regex(/^[A-Za-z0-9/_+=.@-]+\/$/, 'Ends with / and uses secret name characters'),
  /** Secret name prefix of alert webhook URLs, for example `spur/test/alerts/` (Q-806). */
  SPUR_ALERT_SECRETS_PREFIX: z
    .string()
    .regex(/^[A-Za-z0-9/_+=.@-]+\/$/, 'Ends with / and uses secret name characters')
    .optional(),
  /** Secret name prefix of event webhook values, for example `spur/test/webhooks/` (CR-092). */
  SPUR_WEBHOOK_SECRETS_PREFIX: z
    .string()
    .regex(/^[A-Za-z0-9/_+=.@-]+\/$/, 'Ends with / and uses secret name characters')
    .optional(),
  SPUR_SECRETS_KMS_KEY_ID: z.string().min(1),
  SPUR_SCHEDULE_GROUP: z.string().regex(/^[0-9A-Za-z_.-]{1,64}$/, 'Not a schedule group name'),
  SPUR_SCHEDULER_ROLE_ARN: arn,
  SPUR_SES_SENDER: z.email(),
  SPUR_SES_CONFIGURATION_SET: z.string().min(1).optional(),
  SPUR_OIDC_ISSUER: httpsUrl,
  SPUR_OIDC_AUDIENCE: z.string().min(1),
  SPUR_OIDC_JWKS_URI: httpsUrl.optional(),
  /**
   * The channel-subnet function the API invokes for `testChannel` (Q-725, Q-726): a name or ARN.
   * Without it the API's connection test answers CONFIG_INVALID.
   */
  SPUR_CHANNEL_TEST_FUNCTION: z
    .string()
    .regex(/^[A-Za-z0-9:_-]{1,170}$/, 'Not a Lambda function name or ARN')
    .optional(),
  /**
   * The `import` function the API invokes asynchronously for `applyConfigImport` (WP-720, Q-750):
   * a name or ARN. Without it the API runs the import itself before it answers.
   */
  SPUR_IMPORT_FUNCTION: z
    .string()
    .regex(/^[A-Za-z0-9:_-]{1,170}$/, 'Not a Lambda function name or ARN')
    .optional(),
  /**
   * The operator's allowed networks, comma-separated CIDRs: the same variable and parsing as the
   * API's (REQ-SEC-012, CR-038 open point 2, P6 note 6).
   */
  SPUR_CHANNEL_ALLOWED_NETWORKS: z
    .string()
    .optional()
    .transform(commaList)
    .pipe(destinationPolicySchema.shape.allowedNetworks),
});
export type AwsAdapterEnv = z.infer<typeof awsAdapterEnvSchema>;

/** Variables of the `local` set that would point an `aws` client elsewhere (section 4). */
const LOCAL_ONLY = [
  'SPUR_AWS_ACCESS_KEY_ID',
  'SPUR_AWS_SECRET_ACCESS_KEY',
  'SPUR_S3_ENDPOINT',
  'SPUR_SQS_ENDPOINT',
  'SPUR_DYNAMODB_ENDPOINT',
  'SPUR_S3_FORCE_PATH_STYLE',
] as const;

/**
 * The AWS SDK's own endpoint variables: `AWS_ENDPOINT_URL` and `AWS_ENDPOINT_URL_<SERVICE>`.
 * Every SDK client without an explicit endpoint reads them, the tenant `s3` channel clients
 * included, so under `aws` their presence stops start-up (section 4, AC2). Lambda never sets them.
 */
export function isSdkEndpointVariable(name: string): boolean {
  return name === 'AWS_ENDPOINT_URL' || name.startsWith('AWS_ENDPOINT_URL_');
}

/** The variables refused under `aws`, by name only (their values are never read). */
function refusedVariables(source: Record<string, string | undefined>): string[] {
  const names = Object.keys(source).filter(
    (name) => source[name] !== undefined && isSdkEndpointVariable(name),
  );
  for (const name of LOCAL_ONLY) if (source[name] !== undefined) names.push(name);
  return names.sort().map((name) => `${name}: Not allowed under SPUR_RUNTIME=aws`);
}

/** Paths and messages only, never values: an environment value can be a secret. */
export function parseAwsAdapterEnv(source: Record<string, string | undefined>): AwsAdapterEnv {
  const parsed = awsAdapterEnvSchema.safeParse(source);
  const problems = parsed.success
    ? []
    : parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`);
  problems.push(...refusedVariables(source));
  if (!parsed.success || problems.length > 0) {
    throw new SpurError(
      'CONFIG_INVALID',
      `Invalid aws adapter environment: ${problems.join('; ')}`,
      {
        details: { problems },
      },
    );
  }
  return parsed.data;
}

/**
 * The part of the `aws` environment the API's channel clients and uploads read (WP-604b
 * deliverable 4, Q-716): region, payload bucket, the other deployment buckets and tagging, and
 * whether Transfer Family exists (WP-844).
 */
export const awsChannelEnvSchema = awsAdapterEnvSchema.pick({
  SPUR_AWS_REGION: true,
  SPUR_S3_BUCKET: true,
  SPUR_DEPLOYMENT_BUCKETS: true,
  SPUR_S3_RETENTION_TAGS: true,
  SPUR_TRANSFER_ENABLED: true,
  SPUR_CHANNEL_TEST_FUNCTION: true,
  SPUR_IMPORT_FUNCTION: true,
});
export type AwsChannelEnv = z.infer<typeof awsChannelEnvSchema>;

/** `awsChannelEnvSchema`, with CONFIG_INVALID naming paths, never values. */
export function parseAwsChannelEnv(source: Record<string, string | undefined>): AwsChannelEnv {
  const parsed = awsChannelEnvSchema.safeParse(source);
  const problems = [
    ...(parsed.success ? [] : parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`)),
    ...refusedVariables(source),
  ];
  if (parsed.success && problems.length === 0) return parsed.data;
  throw new SpurError('CONFIG_INVALID', `Invalid aws channel environment: ${problems.join('; ')}`, {
    details: { problems },
  });
}

/** The buckets an `s3` channel may never name under `aws`: the payload bucket first (Q-704). */
export function deploymentBucketsOf(
  env: Pick<AwsAdapterEnv, 'SPUR_S3_BUCKET' | 'SPUR_DEPLOYMENT_BUCKETS'>,
): string[] {
  return [...new Set([env.SPUR_S3_BUCKET, ...env.SPUR_DEPLOYMENT_BUCKETS])];
}

/**
 * The headers a presigned upload is signed with, which the console must send (CR-025): those of
 * `presignPutHeaders`, plus the retention tag header when tagging is on (Q-716, Q-703).
 */
export function uploadHeadersFor(
  retentionTags: boolean,
): (key: string, meta: PresignPutMetaLike) => Record<string, string> {
  return (key, meta) => ({
    ...presignPutHeaders(meta),
    ...(retentionTags ? retentionTagHeaders(key) : {}),
  });
}

/** One AWS service of the set, as the test harness names it. */
export type AwsService =
  's3' | 'sqs' | 'dynamodb' | 'secretsmanager' | 'scheduler' | 'ses' | 'opensearch';

/**
 * Integration tests only: an emulator endpoint and placeholder credentials per service. No
 * environment variable reaches this; a deployment never sets it (section 4, AC2).
 */
export type AwsTestHarness = Partial<
  Record<AwsService, { endpoint: string; credentials?: SigV4Credentials }>
>;

export interface AwsAdapterOptions {
  logger?: Logger;
  /** The set's Clock (REQ-CON-006); default the system clock. In-process callers only. */
  clock?: Clock;
  harness?: AwsTestHarness;
}

export interface AwsAdapterSet extends AdapterSet {
  env: AwsAdapterEnv;
  /** The payload bucket and the other deployment buckets (Q-704). */
  deploymentBuckets: readonly string[];
  /** OIDC identity verification (ADR-010); the API completes the principal (Q-070). */
  identity: OidcTokenVerifier;
  /** The headers of a presigned upload to `key` (Q-716). */
  uploadHeaders(key: string, meta: PresignPutMetaLike): Record<string, string>;
  /** The SDK clients, for bootstrap steps and tests. */
  clients: {
    s3: S3Client;
    sqs: SQSClient;
    dynamo: DynamoDBClient;
    secrets: SecretsManagerClient;
    scheduler: SchedulerClient;
    ses: SESv2Client;
  };
  /** Closes the clients. */
  close(): void;
}

/** Without `throwOnRequestTimeout` the SDK only logs a warning when a request times out. */
const timeouts = (requestTimeout: number) => ({
  connectionTimeout: Math.min(requestTimeout, 2_000),
  requestTimeout,
  socketTimeout: requestTimeout,
  throwOnRequestTimeout: true,
});

/**
 * The tokens port under `aws`. An OIDC token names no tenant (Q-070): the API verifies the
 * identity and completes the principal from the membership table, so this port verifies the
 * token and then refuses it, never guessing a tenant.
 */
function oidcTokensPort(identity: OidcTokenVerifier): TokenVerifier {
  return {
    async verify(bearer) {
      await identity.verifyIdentity(bearer);
      throw new SpurError('NOT_FOUND', 'Invalid bearer token', { details: { reason: 'tenant' } });
    },
  };
}

/**
 * The `aws` adapter set (REQ-ARC-002, WP-604b): S3 blob store with retention tags, SQS queue,
 * DynamoDB tracking store, signed OpenSearch index, config snapshots on S3 and DynamoDB, Secrets
 * Manager, EventBridge Scheduler, SES, the generic OIDC verifier, the system clock and QuickJS.
 * Synchronous and with no request at build: resources come from CDK (WP-601, WP-602).
 */
export function createAwsAdapters(
  source: Record<string, string | undefined>,
  options: AwsAdapterOptions = {},
): AwsAdapterSet {
  const env = parseAwsAdapterEnv(source);
  const logger = options.logger ?? silentLogger;
  const clock = options.clock ?? new SystemClock();
  const harness = options.harness ?? {};
  // Region only: the AWS endpoints and the default credential chain (section 4).
  const config = (service: AwsService) => {
    const override = harness[service];
    return {
      region: env.SPUR_AWS_REGION,
      ...(override === undefined
        ? {}
        : {
            endpoint: override.endpoint,
            ...(override.credentials === undefined ? {} : { credentials: override.credentials }),
          }),
    };
  };
  const clients = {
    s3: new S3Client({
      ...config('s3'),
      ...(harness.s3 === undefined ? {} : { forcePathStyle: true }),
      requestHandler: timeouts(30_000),
      // S3BlobStore keeps its own SHA-256; the SDK's default checksums would also end up in
      // presigned URLs.
      requestChecksumCalculation: 'WHEN_REQUIRED',
      responseChecksumValidation: 'WHEN_REQUIRED',
    }),
    sqs: new SQSClient({
      ...config('sqs'),
      ...(harness.sqs === undefined ? {} : { useQueueUrlAsEndpoint: false }),
      requestHandler: timeouts(30_000),
    }),
    dynamo: new DynamoDBClient({
      ...config('dynamodb'),
      maxAttempts: DYNAMODB_ATTEMPTS,
      requestHandler: timeouts(env.SPUR_DYNAMODB_TIMEOUT_MS),
    }),
    secrets: new SecretsManagerClient(config('secretsmanager')),
    scheduler: new SchedulerClient(config('scheduler')),
    ses: new SESv2Client(config('ses')),
  };
  const search = harness.opensearch;
  const transport = openSearchTransport(search?.endpoint ?? env.SPUR_OPENSEARCH_URL, {
    sigv4: {
      region: env.SPUR_AWS_REGION,
      ...(search?.credentials === undefined
        ? {}
        : { getCredentials: async () => search.credentials as SigV4Credentials }),
    },
  });
  const queueUrls = {
    ingest: env.SPUR_SQS_INGEST_URL,
    process: env.SPUR_SQS_PROCESS_URL,
    flush: env.SPUR_SQS_FLUSH_URL,
    deliver: env.SPUR_SQS_DELIVER_URL,
    ...(env.SPUR_SQS_LARGE_URL === undefined ? {} : { large: env.SPUR_SQS_LARGE_URL }),
    ...(env.SPUR_SQS_WEBHOOK_URL === undefined ? {} : { webhook: env.SPUR_SQS_WEBHOOK_URL }),
  };
  const blobs = new S3BlobStore({
    client: clients.s3,
    bucket: env.SPUR_S3_BUCKET,
    retentionTags: env.SPUR_S3_RETENTION_TAGS,
  });
  const tracking = createDynamoTrackingStore({
    tableName: env.SPUR_DYNAMODB_TABLE,
    client: createDocumentClient(clients.dynamo),
    clock,
  });
  const identity = new OidcTokenVerifier({
    issuer: env.SPUR_OIDC_ISSUER,
    audience: env.SPUR_OIDC_AUDIENCE,
    ...(env.SPUR_OIDC_JWKS_URI === undefined ? {} : { jwksUri: env.SPUR_OIDC_JWKS_URI }),
    clock,
  });
  return {
    blobs,
    queue: new SqsJobQueue({ client: clients.sqs, queueUrls }),
    consumer: new SqsJobConsumer({
      client: clients.sqs,
      queueUrls,
      waitTimeSeconds: env.SPUR_SQS_WAIT_SECONDS,
      logger,
    }),
    tracking,
    search: new OpenSearchIndex({ transport }),
    configSnapshots: new BlobConfigSnapshots({ blobs, tracking }),
    schedules: new EventBridgeScheduleStore({
      client: clients.scheduler,
      groupName: env.SPUR_SCHEDULE_GROUP,
      ingestQueueArn: env.SPUR_SQS_INGEST_ARN,
      roleArn: env.SPUR_SCHEDULER_ROLE_ARN,
      logger,
    }),
    secrets: new SecretsManagerSecretStore({
      client: clients.secrets,
      prefix: env.SPUR_SECRETS_PREFIX,
      ...(env.SPUR_ALERT_SECRETS_PREFIX === undefined
        ? {}
        : { alertPrefix: env.SPUR_ALERT_SECRETS_PREFIX }),
      ...(env.SPUR_WEBHOOK_SECRETS_PREFIX === undefined
        ? {}
        : { webhookPrefix: env.SPUR_WEBHOOK_SECRETS_PREFIX }),
      kmsKeyId: env.SPUR_SECRETS_KMS_KEY_ID,
      logger,
    }),
    clock,
    mailer: new SesMailer({
      client: clients.ses,
      sender: env.SPUR_SES_SENDER,
      ...(env.SPUR_SES_CONFIGURATION_SET === undefined
        ? {}
        : { configurationSetName: env.SPUR_SES_CONFIGURATION_SET }),
      logger,
    }),
    tokens: oidcTokensPort(identity),
    scripts: createQuickJsRuntime(),
    env,
    deploymentBuckets: deploymentBucketsOf(env),
    identity,
    uploadHeaders: uploadHeadersFor(env.SPUR_S3_RETENTION_TAGS),
    clients,
    close() {
      for (const client of Object.values(clients)) client.destroy();
    },
  };
}
