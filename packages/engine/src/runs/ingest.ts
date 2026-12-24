import { randomUUID } from 'node:crypto';
import {
  type ChannelLogger,
  createChannelStateStore,
  pollChannel,
  type ReceiveSink,
} from '@spur/channels';
import { createSnapshotLoader, type SnapshotLoader } from '@spur/config-compiler';
import { type JobMessage, jobMessageSchema, SpurError } from '@spur/domain';
import type { CompiledChannel, JobHandler, ReceivedJob } from '@spur/ports';
import { correlationOf, errorFields, type LogSink, withCorrelation } from '../logging.ts';
import { createMetrics, METRIC_UNITS, type MetricName } from '../metrics.ts';
import { inboundLegOf } from '../parse/config.ts';
import { createReceiveSink } from '../receive/index.ts';
import type { EngineDeps } from '../types.ts';
import { checkRun } from './complete.ts';
import { endEmptyRun } from './receive.ts';
import { derivedId } from './schedules.ts';

/** Whether the transport deletes the message or delivers it again. */
type Verdict = 'ack' | 'fail';

/**
 * The run of one tick. A schedule sends the same job at every tick, so the job's run id cannot be the
 * tick's. The message id is the same for every delivery of one tick's message and new for the next
 * tick, so a redelivered tick goes on in its own run (SPEC-Q-283).
 */
export const tickRunId = (channelId: string, messageId: string): string =>
  derivedId(`tick|${channelId}|${messageId}`);

interface Ingest {
  deps: EngineDeps;
  sink: ReceiveSink;
  snapshots: SnapshotLoader;
}

/**
 * The `ingest` queue handler (section 8 "Physical jobs", "Run modes" scheduled). Each job is one poll
 * of the inbound channel it names (SPEC-Q-256, decided): one run per tick, trigger `schedule`, open
 * while the poll creates its files and sealed after it (CR-031). A tick that finds no file creates no
 * run (SPEC-Q-283). A tick is skipped while another poll holds the channel lease (REQ-CH-007, Q-049).
 *
 * `createEngineHandlers` does not serve the `ingest` queue with it yet: the worker wires it next to
 * the schedulers (WP-310, WP-602), as `{ ...createEngineHandlers(deps), ingest }`.
 */
export function createIngestHandler(deps: EngineDeps): JobHandler {
  const ingest: Ingest = {
    deps,
    sink: createReceiveSink(deps),
    snapshots: createSnapshotLoader(deps.adapters.configSnapshots),
  };
  return async (batch) => {
    const failed: string[] = [];
    for (const received of batch) {
      if ((await handleTick(ingest, received)) === 'fail') failed.push(received.messageId);
    }
    return failed;
  };
}

async function handleTick(ingest: Ingest, received: ReceivedJob): Promise<Verdict> {
  const { deps } = ingest;
  const { messageId } = received;
  const parsed = jobMessageSchema.safeParse(received.job);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => ({ code: i.code, path: i.path.join('.') }));
    withCorrelation(deps.log, correlationOf(received.job)).error('job.invalid', {
      queue: 'ingest',
      messageId,
      issues,
    });
    return 'ack';
  }
  const job = parsed.data;
  const runId = tickRunId(job.artifactId, messageId);
  const log = withQueue(withCorrelation(deps.log, { ...correlationOf(job), runId }));
  if (job.stage !== 'received') {
    log.error('job.no_handler', { messageId, code: 'INTERNAL' });
    return 'fail';
  }
  try {
    const config = await ingest.snapshots.load(job.tenantId);
    const channel = config.channels.find((c) => c.id === job.artifactId && c.direction === 'in');
    if (channel === undefined) {
      // A schedule the next sync removes (`syncSchedules`).
      log.warn('ingest.no_channel', { messageId, channelId: job.artifactId });
      return 'ack';
    }
    const routeId = inboundLegOf(config, channel.id)?.route.id;
    return await poll(ingest, job, channel, runId, routeId, log);
  } catch (error) {
    log.error('ingest.failed', { messageId, ...errorFields(error) });
    return 'fail';
  }
}

async function poll(
  { deps, sink }: Ingest,
  job: JobMessage,
  channel: CompiledChannel,
  runId: string,
  routeId: string | undefined,
  log: LogSink,
): Promise<Verdict> {
  const { tracking, clock, secrets } = deps.adapters;
  const { tenantId } = job;
  const found = await tracking.getRun(tenantId, runId);
  if (found !== null && found.open !== true) {
    // A redelivery after the poll was sealed: polling again would add files to a finished run.
    await checkRun(deps, tenantId, runId);
    return 'ack';
  }

  // The run is created with the first file, so a tick that finds nothing writes no run.
  let started: Promise<void> | undefined = found === null ? undefined : Promise.resolve();
  const startRun = async (): Promise<void> => {
    const run = await tracking.createRun(tenantId, {
      id: runId,
      trigger: 'schedule',
      startedAt: clock.now().toISOString(),
      open: true,
      ...(routeId === undefined ? {} : { routeId }),
    });
    if (run.open !== true) {
      // Another delivery of this tick sealed the run between the read above and the lease.
      throw new SpurError('CONFLICT', 'The tick run is sealed and takes no other file');
    }
  };
  const runSink: ReceiveSink = {
    async receive(...args) {
      started ??= startRun();
      await started;
      return sink.receive(...args);
    },
  };

  const result = await pollChannel(channel, {
    tenantId,
    registry: deps.channels,
    secrets,
    state: createChannelStateStore(tracking, clock, tenantId),
    sink: runSink,
    clock,
    logger: channelLogger(deps, log),
    runId,
    // A holder of its own: a second delivery of this tick must not share the lease with the first.
    holder: `${runId}.${randomUUID()}`,
  });
  if (result.status === 'skipped') {
    if (found !== null) {
      // This tick's own run is still polling, or died while it held the lease: come back later.
      log.info('ingest.tick_busy', { channelId: channel.id });
      return 'fail';
    }
    log.info('ingest.tick_skipped', { channelId: channel.id, reason: 'lease-held' });
    return 'ack';
  }
  if (started !== undefined) {
    await tracking.sealRun(tenantId, runId);
    // A poll that failed before it stored a file shows as a failed run.
    if (result.errorCode !== undefined) await endEmptyRun(deps, tenantId, runId);
    await checkRun(deps, tenantId, runId);
  }
  log.info('ingest.tick_done', {
    channelId: channel.id,
    run: started !== undefined,
    received: result.received,
    failed: result.failed,
    ...(result.errorCode === undefined ? {} : { errorCode: result.errorCode }),
  });
  return 'ack';
}

/** Every line names the queue, as the stage handlers' lines do. */
function withQueue(log: LogSink): LogSink {
  return {
    info: (message, data) => log.info(message, { queue: 'ingest', ...data }),
    warn: (message, data) => log.warn(message, { queue: 'ingest', ...data }),
    error: (message, data) => log.error(message, { queue: 'ingest', ...data }),
  };
}

/** The channel code's logger, with its metrics (`ChannelPollFailures`, REQ-CH-011) as EMF lines. */
function channelLogger(deps: EngineDeps, log: LogSink): ChannelLogger {
  const metrics = createMetrics(deps.metrics, deps.adapters.clock);
  return {
    info: (message, data) => log.info(message, data),
    warn: (message, data) => log.warn(message, data),
    error: (message, data) => log.error(message, data),
    metric(name, value, dimensions) {
      if (Object.hasOwn(METRIC_UNITS, name)) metrics.emit(name as MetricName, value, dimensions);
    },
  };
}
