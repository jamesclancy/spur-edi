import { createAwsAdapters } from '@spur/adapters-aws';
import { createAdapters } from '@spur/adapters-local';
import {
  type ChannelRegistry,
  createWebhookClient,
  type DestinationPolicy,
  destinationPolicyFor,
  type WebhookClient,
} from '@spur/channels';
import {
  createEngineHandlers,
  createIngestHandler,
  type EngineAdapters,
  type EngineDeps,
  type FileLimits,
  fileLimitsFrom,
  type LogSink,
  largeAttemptLimitFrom,
  type MetricsSink,
  type StageDefinition,
} from '@spur/engine';
import type { AdapterSet, JobHandler, QueueName, Runtime } from '@spur/ports';
import { createHousekeeping, type Housekeeping, type HousekeepingOptions } from './housekeeping.ts';
import { stdoutLog, stdoutMetrics } from './stdout.ts';
import { createWebhookHandler } from './webhook.ts';

/** One handler per job queue. */
export type Worker = Record<QueueName, JobHandler>;

export interface WorkerOptions {
  /** Channel types the deliver stage sends through. The caller registers them at start-up. */
  channels: ChannelRegistry;
  /** Defaults to JSON lines on stdout. */
  log?: LogSink;
  /** Defaults to stdout, where CloudWatch reads embedded metric lines. */
  metrics?: MetricsSink;
  /** Defaults to the stages registered in `packages/engine`; tests pass their own. */
  stages?: readonly StageDefinition[];
  /**
   * The size caps; `fileLimitsFrom(env)` reads them. Default: 50 MB and no large-file path. The
   * receive sink and the flush stage take `maxFileBytes` (NFR-06, WP-715).
   */
  limits?: FileLimits;
  /** Attempts of a `large` job (CR-048); `largeAttemptLimitFrom(env)` reads it. Default 3. */
  largeAttemptLimit?: number;
  /**
   * The destination policy of event webhook deliveries (REQ-SEC-012, WP-813). Default enforced,
   * as under `aws`; the local worker passes the policy of its runtime.
   */
  webhookDestinations?: DestinationPolicy;
  /** Replaces the webhook client built over `webhookDestinations` (tests). */
  webhookClient?: Pick<WebhookClient, 'postSigned'>;
}

/**
 * The handlers the Lambda entries and the local process share (REQ-ARC-005). The `ingest` queue
 * carries the schedules' ticks (section 8 "Run modes" scheduled): each is one poll of the channel
 * it names, served by the engine's tick handler over the same dependencies as the other queues.
 */
export function createWorker(adapters: EngineAdapters, options: WorkerOptions): Worker {
  const { channels, log = stdoutLog, metrics = stdoutMetrics, stages, limits } = options;
  const { largeAttemptLimit } = options;
  const deps: EngineDeps = {
    adapters,
    channels,
    log,
    metrics,
    ...limits,
    ...(largeAttemptLimit === undefined ? {} : { largeAttemptLimit }),
  };
  // The stage list has nothing on `ingest` or `webhook`, so the engine warns that the queue has no
  // handler; the tick handler and the webhook handler below serve them, so that line would mislead.
  const own = new Set<unknown>(['ingest', 'webhook']);
  const quiet: LogSink = {
    ...log,
    warn: (message, data) => {
      if (message === 'engine.queue_without_handler' && own.has(data?.queue)) return;
      log.warn(message, data);
    },
  };
  const handlers = createEngineHandlers({ ...deps, log: quiet }, stages);
  const webhook = createWebhookHandler({
    snapshots: adapters.configSnapshots,
    secrets: adapters.secrets,
    tracking: adapters.tracking,
    queue: adapters.queue,
    clock: adapters.clock,
    client:
      options.webhookClient ??
      createWebhookClient(options.webhookDestinations ?? destinationPolicyFor('aws', [])),
    log,
  });
  return { ...handlers, ingest: createIngestHandler(deps), webhook };
}

/**
 * The adapter set named by `SPUR_RUNTIME` (REQ-ARC-002): `createAwsAdapters` under `aws`,
 * `createAdapters` otherwise, which validates the value.
 */
export function adaptersFor(env: Record<string, string | undefined>, log: LogSink): AdapterSet {
  if (env.SPUR_RUNTIME === 'aws') return createAwsAdapters(env, { logger: log });
  return createAdapters(env.SPUR_RUNTIME as Runtime, env, { logger: log });
}

/**
 * Builds the adapter set named by `SPUR_RUNTIME` and the worker over it (REQ-ARC-002). There is
 * no default: a worker that fell back to memory adapters would acknowledge jobs it cannot see.
 * Throws `CONFIG_INVALID` when the value is missing or unknown, or its environment is invalid.
 * The size caps come from the environment (`fileLimitsFrom`), for the receive sink and the flush
 * stage alike (NFR-06, WP-715). Tests may pass their own adapter set.
 */
export function buildWorker(
  env: Record<string, string | undefined>,
  options: WorkerOptions,
  adapters: AdapterSet = adaptersFor(env, options.log ?? stdoutLog),
): Worker {
  return createWorker(adapters, {
    limits: fileLimitsFrom(env),
    largeAttemptLimit: largeAttemptLimitFrom(env),
    // REQ-SEC-012: off under `local` and `memory` only, so the loopback twins work.
    webhookDestinations: destinationPolicyFor(env.SPUR_RUNTIME === 'aws' ? 'aws' : 'local', []),
    ...options,
  });
}

/**
 * Builds the adapter set named by `SPUR_RUNTIME` and the housekeeping job over it: the Lambda entry.
 * It takes no age-limit override, so the queued safety net runs at `STALE_QUEUED_SECONDS` (CR-035
 * Decision 1). Under `aws`, where every process shares the scheduler, it also finishes poll
 * schedule syncs that the API could not (WP-857); locally the worker syncs at start (Q-289).
 */
export function buildHousekeeping(
  env: Record<string, string | undefined>,
  options: Partial<Omit<HousekeepingOptions, 'staleQueuedSeconds'>> = {},
  adapters: AdapterSet = adaptersFor(env, options.log ?? stdoutLog),
): Housekeeping {
  const log = options.log ?? stdoutLog;
  const { schedules, tracking, configSnapshots } = adapters;
  return createHousekeeping(adapters, {
    ...(env.SPUR_RUNTIME === 'aws'
      ? { scheduleRetry: { schedules, tracking, configSnapshots } }
      : {}),
    log,
    metrics: options.metrics ?? stdoutMetrics,
    ...(options.retentionProbes === undefined ? {} : { retentionProbes: options.retentionProbes }),
  });
}
