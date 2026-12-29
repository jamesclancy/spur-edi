import { randomUUID } from 'node:crypto';
import {
  type ChannelLogger,
  createChannelStateStore,
  pollChannel,
  type ReceiveSink,
} from '@spur/channels';
import { createSnapshotLoader, type SnapshotLoader } from '@spur/config-compiler';
import { type DocumentJob, documentJobSchema, SpurError } from '@spur/domain';
import type { CompiledChannel, JobHandler, ReceivedJob, Run } from '@spur/ports';
import { correlationOf, errorFields, type LogSink, withCorrelation } from '../logging.ts';
import { createMetrics, METRIC_UNITS, type MetricName } from '../metrics.ts';
import { inboundLegOf } from '../parse/config.ts';
import { createReceiveSink } from '../receive/index.ts';
import type { EngineDeps } from '../types.ts';
import { checkRun } from './complete.ts';
import { endEmptyRun, pollableChannels } from './receive.ts';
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
 * A job whose run id names a `manual` run that `runRoute` created polls that run's route instead
 * (WP-309d).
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
  const parsed = documentJobSchema.safeParse(received.job);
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
  let log = withQueue(withCorrelation(deps.log, correlationOf(job)));
  if (job.stage !== 'received') {
    log.error('job.no_handler', { messageId, code: 'INTERNAL' });
    return 'fail';
  }
  try {
    // A scheduled job's run id names its schedule and never a run (SPEC-Q-283); `runRoute`'s names
    // the manual run it created.
    const named = await deps.adapters.tracking.getRun(job.tenantId, job.runId);
    if (named !== null) return await pollRoute(ingest, received, named, log);
    const runId = tickRunId(job.artifactId, messageId);
    log = withQueue(withCorrelation(deps.log, { ...correlationOf(job), runId }));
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

/**
 * A manual poll that `runRoute` queued (WP-309d): every pollable inbound channel of the run's route,
 * one after another, into the run; then the seal (CR-031).
 */
async function pollRoute(
  { deps, sink, snapshots }: Ingest,
  { messageId, receiveCount }: ReceivedJob,
  run: Run,
  log: LogSink,
): Promise<Verdict> {
  const { tracking, clock, secrets } = deps.adapters;
  const { tenantId, id: runId, routeId } = run;
  if (run.trigger !== 'manual') {
    log.warn('ingest.unexpected_run', { messageId, trigger: run.trigger });
    return 'ack';
  }
  if (run.open !== true) {
    // A redelivery after the seal: polling again would add files to a finished run.
    await checkRun(deps, tenantId, runId);
    return 'ack';
  }
  const end = async (failed: boolean): Promise<void> => {
    await tracking.sealRun(tenantId, runId);
    if (failed) await endEmptyRun(deps, tenantId, runId);
    await checkRun(deps, tenantId, runId);
  };
  const config = await snapshots.load(tenantId);
  const route = config.routes.find((r) => r.id === routeId);
  const channels = route === undefined ? [] : pollableChannels(config, route, deps.channels);
  if (channels.length === 0) {
    log.warn('ingest.no_channel', { messageId, routeId: routeId ?? null });
    await end(true);
    return 'ack';
  }

  let polled = 0;
  let pollFailed = false;
  let receivedFiles = 0;
  let failedFiles = 0;
  for (const channel of channels) {
    const result = await pollChannel(channel, {
      tenantId,
      registry: deps.channels,
      secrets,
      state: createChannelStateStore(tracking, clock, tenantId),
      sink,
      clock,
      logger: channelLogger(deps, log),
      runId,
      // A holder of its own: a second delivery of this job must not share the lease with the first.
      holder: `${runId}.${randomUUID()}`,
    });
    if (result.status === 'skipped') {
      if (receiveCount > 1) {
        // SPEC-Q-302: the lease may be the one an earlier delivery of this job held when it died.
        // Come back once it has ended; the files polled so far are not received twice (REQ-CH-002).
        log.info('ingest.manual_busy', { channelId: channel.id });
        return 'fail';
      }
      // SPEC-Q-300 point 2: skipped, as a scheduled tick is.
      log.info('ingest.manual_skipped', { channelId: channel.id, reason: 'lease-held' });
      continue;
    }
    polled++;
    receivedFiles += result.received;
    failedFiles += result.failed;
    if (result.errorCode !== undefined) pollFailed = true;
  }
  // SPEC-Q-300 point 3: a run that polled nothing, or whose poll failed, ends `error` if empty.
  await end(polled === 0 || pollFailed);
  log.info('ingest.manual_done', {
    routeId: routeId ?? null,
    channels: channels.length,
    polled,
    received: receivedFiles,
    failed: failedFiles,
  });
  return 'ack';
}

async function poll(
  { deps, sink }: Ingest,
  job: DocumentJob,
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
