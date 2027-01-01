import {
  type AwsAdapterSet,
  AwsAs2TransferTransport,
  AwsS3ChannelClient,
  createAwsAdapters,
  createAwsS3ClientFactory,
  createChannelTestHandler,
  parseAwsAdapterEnv,
} from '@spur/adapters-aws';
import {
  AS2_WITHOUT_TRANSFER_MESSAGE,
  type ChannelLogger,
  type ChannelRegistry,
  type ChannelTestResult,
  createChannelRegistry,
  type DestinationPolicy,
  type DestinationResolver,
  destinationPolicyFor,
  type ReceiveSink,
  registerAs2Channel,
  registerDatabaseChannel,
  registerFtpChannels,
  registerHttpChannels,
  registerMailChannels,
  registerS3Channel,
  registerSftpChannel,
  type S3ChannelClient,
  type S3ClientFactory,
} from '@spur/channels';
import { createChannelSettingsRegistry } from '@spur/domain';
import {
  createReceiveSink,
  createRunFunctions,
  type FileLimits,
  fileLimitsFrom,
  type LogSink,
  largeAttemptLimitFrom,
  type MetricsSink,
  withAs2ObjectNames,
} from '@spur/engine';
import type { AdapterSet } from '@spur/ports';
import { createReceiveEventHandler, type ReceiveEventOutcome } from './receive-event.ts';
import { stdoutLog, stdoutMetrics } from './stdout.ts';
import { buildWorker, createWorker, type Worker } from './worker.ts';

/**
 * The destination policy of the `aws` worker: `destinationPolicyFor('aws', …)` over the same
 * `SPUR_CHANNEL_ALLOWED_NETWORKS` the API reads (REQ-SEC-012, CR-038 open point 2, P6 note 6).
 */
export function awsDestinationPolicy(
  source: Record<string, string | undefined>,
): DestinationPolicy {
  return destinationPolicyFor('aws', parseAwsAdapterEnv(source).SPUR_CHANNEL_ALLOWED_NETWORKS);
}

export interface AwsChannelRegistryOptions {
  adapters: Pick<AdapterSet, 'blobs' | 'tracking' | 'clock' | 'configSnapshots'>;
  env: AwsAdapterSet['env'];
  deploymentBuckets: readonly string[];
  /** The receive sink of `http-out` with `storeResponse`. */
  sink?: ReceiveSink;
  logger?: ChannelLogger;
  /** Replaces the system resolver (tests). */
  resolve?: DestinationResolver;
  /** The `s3` client factory; default the AWS SDK one, without the endpoint override. */
  s3ClientFactory?: S3ClientFactory;
}

/**
 * The channel types of the `aws` worker (WP-604b deliverable 4): `s3`, `sftp`, `ftp`, `ftps`,
 * `http-in` (settings only) and `http-out`, `smtp`, `imap`, `pop3`, `ses-in`, `database` (WP-707),
 * and `as2` on Transfer Family (unavailable without it, WP-844), all with the destination policy of `awsDestinationPolicy`. No `localdir`: it
 * would read the function's own disk. `s3` channels use only their own credentials and never name
 * a deployment bucket (Q-704). The API's `aws` registry makes the same client choices (Q-666).
 */
export function buildAwsChannelRegistry(options: AwsChannelRegistryOptions): ChannelRegistry {
  const { adapters, env } = options;
  const registry = createChannelRegistry(createChannelSettingsRegistry());
  const destinations = {
    destinations: destinationPolicyFor('aws', env.SPUR_CHANNEL_ALLOWED_NETWORKS),
    ...(options.resolve === undefined ? {} : { resolve: options.resolve }),
  };
  registerHttpChannels(registry, {
    clock: adapters.clock,
    ...destinations,
    config: adapters.configSnapshots,
    ...(options.sink === undefined ? {} : { sink: options.sink }),
  });
  registerSftpChannel(registry, destinations);
  registerFtpChannels(registry, destinations);
  registerMailChannels(registry, destinations);
  // WP-707: verified TLS is required because the policy is enforced (REQ-SEC-004).
  registerDatabaseChannel(registry, destinations);
  // Q-704: no endpoint override, credentials required, no deployment bucket.
  registerS3Channel(registry, {
    clientFactory: options.s3ClientFactory ?? createAwsS3ClientFactory(),
    requireCredentials: true,
    deploymentBuckets: options.deploymentBuckets,
  });
  // WP-844: without a Transfer Family server (`SPUR_TRANSFER_ENABLED` unset), `as2` refuses every
  // test and send with the reason, and no Transfer client is built.
  registerAs2Channel(
    registry,
    env.SPUR_TRANSFER_ENABLED
      ? {
          transport: withAs2ObjectNames(
            new AwsAs2TransferTransport({
              bucket: env.SPUR_S3_BUCKET,
              region: env.SPUR_AWS_REGION,
            }),
          ),
          tracking: adapters.tracking,
        }
      : { unavailable: AS2_WITHOUT_TRANSFER_MESSAGE },
  );
  return registry;
}

/**
 * The size caps of the `aws` worker (CR-044). Without the `large` queue's URL, which WP-709b
 * deploys, the large-file path stays off: a file above the Lambda cap fails with FILE_TOO_LARGE
 * as in v1 instead of waiting on a queue that does not exist. Q-800
 */
export function awsFileLimits(
  source: Record<string, string | undefined>,
  env: AwsAdapterSet['env'],
): FileLimits {
  const limits = fileLimitsFrom(source);
  if (env.SPUR_SQS_LARGE_URL !== undefined) return limits;
  return { maxFileBytes: limits.maxFileBytes, largeFileMaxBytes: limits.maxFileBytes };
}

/** What the Lambda container builds once and every invocation reuses. */
export interface LambdaContainer {
  worker: Worker;
  channels: ChannelRegistry;
}

export interface AwsLambdaContainer extends LambdaContainer {
  adapters: AwsAdapterSet;
  /** The connection test the API invokes under `aws` (Q-725). */
  channelTest: (event: unknown) => Promise<ChannelTestResult>;
  /** The `job-ingest` handler: pushed files and AS2 MDN events (WP-602c, Q-691). */
  receiveEvent: (event: unknown) => Promise<ReceiveEventOutcome>;
  close(): void;
}

export interface LambdaContainerOptions {
  log?: LogSink;
  metrics?: MetricsSink;
  resolve?: DestinationResolver;
  /** The `s3` client factory of the `aws` registry; default the AWS SDK one (tests replace it). */
  s3ClientFactory?: S3ClientFactory;
  /** The payload bucket client of `job-ingest`; default the SDK one on the function's role. */
  inboxClient?: S3ChannelClient;
  /** Outside `aws` only: the adapter set; default the one `SPUR_RUNTIME` names. Tests pass theirs. */
  adapters?: AdapterSet;
}

/**
 * The worker of a Lambda container for `SPUR_RUNTIME` (REQ-ARC-002). Under `aws`: the `aws`
 * adapter set, the `aws` channel registry (P6 note 6) and the connection test handler (Q-725).
 * Under `memory` the container registers no channel type, as before: its set holds no files.
 */
export function buildLambdaContainer(
  env: Record<string, string | undefined>,
  options: LambdaContainerOptions = {},
): LambdaContainer | AwsLambdaContainer {
  const log = options.log ?? stdoutLog;
  const metrics = options.metrics ?? stdoutMetrics;
  if (env.SPUR_RUNTIME !== 'aws') {
    const channels = createChannelRegistry(createChannelSettingsRegistry());
    const worker = buildWorker(env, { channels, log, metrics }, options.adapters);
    return { worker, channels };
  }
  const adapters = createAwsAdapters(env, { logger: log });
  const limits = awsFileLimits(env, adapters.env);
  // `http-out` with `storeResponse` receives into the stage handlers' sink, which needs the
  // registry it is part of: the sink is made once the registry exists.
  let receiveSink: ReceiveSink | undefined;
  const sink: ReceiveSink = {
    receive: (...args) => {
      receiveSink ??= createReceiveSink({ adapters, channels, log, metrics, ...limits });
      return receiveSink.receive(...args);
    },
  };
  const channels = buildAwsChannelRegistry({
    adapters,
    env: adapters.env,
    deploymentBuckets: adapters.deploymentBuckets,
    sink,
    logger: log,
    ...(options.resolve === undefined ? {} : { resolve: options.resolve }),
    ...(options.s3ClientFactory === undefined ? {} : { s3ClientFactory: options.s3ClientFactory }),
  });
  // Q-704: pushed files are read with the function's own role, scoped by IAM to the inbox; no
  // credentials and no endpoint, never a tenant's channel settings.
  const ownInbox = new AwsS3ChannelClient({
    region: adapters.env.SPUR_AWS_REGION,
    forcePathStyle: false,
  });
  const runs = createRunFunctions({ adapters, channels, log, metrics, ...limits });
  return {
    worker: createWorker(adapters, {
      channels,
      log,
      metrics,
      limits,
      largeAttemptLimit: largeAttemptLimitFrom(env),
      webhookDestinations: destinationPolicyFor('aws', adapters.env.SPUR_CHANNEL_ALLOWED_NETWORKS),
    }),
    channels,
    adapters,
    receiveEvent: createReceiveEventHandler({
      snapshots: { load: (tenantId) => adapters.configSnapshots.current(tenantId) },
      sink: runs.eventSink,
      inbox: options.inboxClient ?? ownInbox,
      bucket: adapters.env.SPUR_S3_BUCKET,
      tracking: adapters.tracking,
      clock: adapters.clock,
      log,
    }),
    channelTest: createChannelTestHandler({
      registry: channels,
      secrets: adapters.secrets,
      clock: adapters.clock,
      logger: log,
    }),
    close: () => {
      ownInbox.destroy();
      adapters.close();
    },
  };
}
