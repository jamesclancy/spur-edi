import { createAwsS3ClientFactory, parseLocalStackEnv } from '@spur/adapters-aws';
import { createMemoryTrackingStore } from '@spur/adapters-local';
import { destinationPolicyFor, type ReceiveSink, type StubMdnMode } from '@spur/channels';
import { compileTenantConfig } from '@spur/config-compiler';
import { createDbClient } from '@spur/db';
import { SpurError } from '@spur/domain';
import {
  createReceiveSink,
  createRunFunctions,
  errorFields,
  fileLimitsFrom,
  type LogSink,
  largeAttemptLimitFrom,
  type MetricsSink,
  type RunFunctions,
  ScheduleSyncError,
  scheduleIdOf,
  syncSchedules,
} from '@spur/engine';
import type { AdapterSet, Clock } from '@spur/ports';
import {
  createHousekeeping,
  createHousekeepingPasses,
  type HousekeepingPasses,
  type HousekeepingTimers,
  startHousekeepingSchedules,
} from '../housekeeping.ts';
import { stdoutLog, stdoutMetrics } from '../stdout.ts';
import { createWorker } from '../worker.ts';
import { buildLocalChannelRegistry, prepareAs2StubRoot } from './channels.ts';
import { type LocalWorkerEnv, parseLocalWorkerEnv } from './env.ts';
import { gateHandlers } from './limit.ts';
import { buildLocalRuntime, type LocalRuntime } from './runtime.ts';
import { type EventSources, type InboxBucket, startEventSources } from './sources.ts';

/** Puts the tenants' snapshots into the adapters' snapshot store before the sources start. */
export type SnapshotPublisher = (adapters: AdapterSet, tenants: readonly string[]) => Promise<void>;

export interface LocalWorkerOptions {
  log?: LogSink;
  metrics?: MetricsSink;
  /**
   * Default: built from the environment, and closed by `stop`. A runtime passed in is left open,
   * so a test can stop the worker and start another on the same stores; `stop` then removes the
   * poll schedules this worker added to it, so its tenants' channels are not polled after it
   * stops (WP-310d). The schedules of a runtime the worker owns go when it is closed.
   */
  runtime?: LocalRuntime;
  /** Default under `memory`: compile each tenant from `SPUR_DATABASE_URL`. None under `local`. */
  publishSnapshots?: SnapshotPublisher;
  /** How long each compose service has to answer at start. */
  startTimeoutMs?: number;
  /** Default true: the every-15-minutes and daily housekeeping schedules (WP-311). */
  housekeeping?: boolean;
  /**
   * The `Clock` of the runtime the worker builds (REQ-CON-006, CR-037 decision point 2). Default
   * the system clock; ignored when `runtime` is passed, whose adapters carry their own. For
   * in-process callers only: no environment variable sets it.
   */
  clock?: Clock;
  /**
   * The MDN the AS2 folder stub reports for each send, by connector id (Q-590, CR-037 section 11
   * `mdn` faults); default positive. Called at each send that expects an MDN, so a caller may
   * change its answer while the worker runs. For in-process callers only: no environment variable
   * sets it.
   */
  as2MdnMode?: (connectorId: string) => StubMdnMode;
}

/** Runs a housekeeping pass now (CR-037 decision point 2). */
export type LocalHousekeeping = Pick<HousekeepingPasses, 'every15m' | 'daily'>;

export interface LocalWorker {
  runtime: LocalRuntime;
  runs: RunFunctions;
  sources: EventSources;
  /**
   * Runs a housekeeping pass now, on the runtime's clock. It shares the schedules' guards: a pass
   * of the same kind in flight is waited for first, so two never run at once. Available whether
   * or not the schedules run. Rejects once `stop()` has been called.
   */
  housekeeping: LocalHousekeeping;
  /** Stops the sources, waits for the jobs in flight and closes what the worker opened. */
  stop(): Promise<void>;
}

// SPEC-Q-280: the memory snapshot store of `dev:lite` is not shared with the API process.
/**
 * Under `pnpm dev:lite` the snapshot store is memory, so nothing the API publishes reaches it:
 * the worker compiles its tenants itself at start. It writes no `config_snapshot` row, because
 * the versions of a memory store start again at every start.
 */
function databasePublisher(env: LocalWorkerEnv, log: LogSink): SnapshotPublisher {
  return async (adapters, tenants) => {
    if (env.SPUR_DATABASE_URL === undefined) {
      throw new SpurError(
        'CONFIG_INVALID',
        'SPUR_DATABASE_URL is required under SPUR_RUNTIME=memory: the worker compiles its snapshots from it',
        { details: { variable: 'SPUR_DATABASE_URL' } },
      );
    }
    const db = createDbClient({
      connectionString: env.SPUR_DATABASE_URL,
      applicationName: 'spur-worker',
    });
    try {
      for (const tenantId of tenants) {
        try {
          const config = await compileTenantConfig(db.db, tenantId, adapters.clock);
          await adapters.configSnapshots.publish(tenantId, config);
        } catch (error) {
          log.warn('worker.snapshot_failed', { tenantId, ...errorFields(error) });
        }
      }
    } finally {
      await db.close();
    }
  };
}

/**
 * Registers the poll schedules of each tenant's snapshot with the runtime's node-cron store, once at
 * start (Q-289 point 1, decided): a cron change needs a worker restart, as event sources do. A
 * tenant whose sync fails is logged and skipped.
 *
 * The node-cron schedules live and die with this process, so the record of what was applied must
 * too: `syncSchedules` skips a version it has applied already, and under `local` the tracking table
 * outlives the process, so a restart would find the version applied and register nothing.
 *
 * Returns the ids of the schedules it added, so `stop` can remove them from a shared runtime. A
 * sync that fails partway still counts: the schedules it added before failing are returned too
 * (WP-718).
 */
async function startSchedules(
  adapters: AdapterSet,
  tenants: readonly string[],
  log: LogSink,
): Promise<string[]> {
  const applied = createMemoryTrackingStore({ clock: adapters.clock });
  const deps = { schedules: adapters.schedules, tracking: applied, log };
  const ids: string[] = [];
  for (const tenantId of tenants) {
    try {
      const result = await syncSchedules(
        deps,
        tenantId,
        await adapters.configSnapshots.current(tenantId),
      );
      ids.push(...result.upserted.map((channelId) => scheduleIdOf(tenantId, channelId)));
    } catch (error) {
      const partial = error instanceof ScheduleSyncError ? error.partial.upserted : [];
      ids.push(...partial.map((channelId) => scheduleIdOf(tenantId, channelId)));
      // The fields of what failed, not of the wrapper, so the line reads as it did before WP-718.
      const cause = error instanceof ScheduleSyncError ? error.cause : error;
      log.warn('worker.schedules_failed', { tenantId, ...errorFields(cause) });
    }
  }
  return ids;
}

/** Removes the schedules a worker added to a runtime it does not own; a failure is logged. */
async function removeSchedules(
  adapters: AdapterSet,
  ids: readonly string[],
  log: LogSink,
): Promise<void> {
  for (const id of ids) {
    try {
      await adapters.schedules.remove(id);
    } catch (error) {
      log.warn('worker.schedule_remove_failed', { scheduleId: id, ...errorFields(error) });
    }
  }
}

/**
 * The local worker process (section 4 local topology, section 6 `apps/worker`): the adapter set of
 * `SPUR_RUNTIME`, the job queues (`large` included, CR-044) through `JobConsumer` with the same handlers as the Lambda
 * entries (REQ-ARC-005), node-cron schedules, the housekeeping schedules (WP-311) and the event
 * sources of the snapshots' channels.
 *
 * Shared runtime caveat (WP-718): a schedule's id is `scheduleIdOf(tenant, channel)`, the same for
 * every worker. Two workers serving one tenant on a shared runtime therefore share its schedules:
 * the second start overwrites the first's, and whichever stops first removes them for both. Give
 * each tenant to one worker (`SPUR_WORKER_TENANTS`); see apps/worker/README.md.
 */
export async function startLocalWorker(
  source: Record<string, string | undefined>,
  options: LocalWorkerOptions = {},
): Promise<LocalWorker> {
  const log = options.log ?? stdoutLog;
  const metrics = options.metrics ?? stdoutMetrics;
  const env = parseLocalWorkerEnv(source);
  // CR-044: SPUR_MAX_FILE_BYTES and SPUR_LARGE_FILE_MAX_BYTES; `large` is consumed in process.
  const limits = fileLimitsFrom(source);
  const owned = options.runtime === undefined;
  const runtime =
    options.runtime ??
    (await buildLocalRuntime(env.SPUR_RUNTIME, source, {
      logger: log,
      ...(options.startTimeoutMs === undefined ? {} : { startTimeoutMs: options.startTimeoutMs }),
      ...(options.clock === undefined ? {} : { clock: options.clock }),
    }));
  const { adapters } = runtime;
  const s3 = createAwsS3ClientFactory();
  let scheduleIds: string[] = [];
  try {
    const publish =
      options.publishSnapshots ??
      (env.SPUR_RUNTIME === 'memory' ? databasePublisher(env, log) : undefined);
    await publish?.(adapters, env.SPUR_WORKER_TENANTS);
    scheduleIds = await startSchedules(adapters, env.SPUR_WORKER_TENANTS, log);

    // One registry for the stage handlers and the run functions.
    const as2StubRoot = await prepareAs2StubRoot(env.SPUR_AS2_STUB_DIR, log);
    // `http-out` with `storeResponse` receives into the stage handlers' sink, which needs the
    // registry it is part of: the sink is made once the registry exists.
    let receiveSink: ReceiveSink | undefined;
    const sink: ReceiveSink = {
      receive: (...args) => {
        receiveSink ??= createReceiveSink({ adapters, channels, log, metrics, ...limits });
        return receiveSink.receive(...args);
      },
    };
    const channels = buildLocalChannelRegistry(runtime.runtime, s3, {
      adapters,
      as2StubRoot,
      sink,
      logger: log,
      ...(options.as2MdnMode === undefined ? {} : { as2MdnMode: options.as2MdnMode }),
    });
    let inbox: InboxBucket | undefined;
    if (runtime.runtime === 'local') {
      const stack = parseLocalStackEnv(source);
      inbox = {
        bucket: stack.SPUR_S3_BUCKET,
        client: s3({
          region: stack.SPUR_AWS_REGION,
          endpoint: stack.SPUR_S3_ENDPOINT,
          forcePathStyle: stack.SPUR_S3_FORCE_PATH_STYLE,
          credentials: {
            accessKeyId: stack.SPUR_AWS_ACCESS_KEY_ID,
            secretAccessKey: stack.SPUR_AWS_SECRET_ACCESS_KEY,
          },
        }),
      };
    }

    const gated = gateHandlers(
      createWorker(adapters, {
        channels,
        log,
        metrics,
        limits,
        largeAttemptLimit: largeAttemptLimitFrom(source),
        // REQ-SEC-012: off under `local` and `memory`, so the loopback twins work.
        webhookDestinations: destinationPolicyFor(runtime.runtime, []),
      }),
      {
        ingest: env.SPUR_WORKER_INGEST_CONCURRENCY,
        process: env.SPUR_WORKER_PROCESS_CONCURRENCY,
        flush: env.SPUR_WORKER_FLUSH_CONCURRENCY,
        deliver: env.SPUR_WORKER_DELIVER_CONCURRENCY,
        large: env.SPUR_WORKER_LARGE_CONCURRENCY,
        // WP-813: each delivery waits at most 5 seconds for its receiver.
        webhook: 4,
      },
    );
    const runs = createRunFunctions({ adapters, channels, log, metrics, ...limits });
    const sources = await startEventSources({
      runs,
      configSnapshots: adapters.configSnapshots,
      tenants: env.SPUR_WORKER_TENANTS,
      log,
      stableMs: env.SPUR_WATCH_STABLE_MS,
      rescanMs: env.SPUR_WATCH_RESCAN_MS,
      inbox,
      inboxPollMs: env.SPUR_S3_INBOX_POLL_MS,
      as2Stub:
        as2StubRoot === undefined ? undefined : { stubRoot: as2StubRoot, clock: adapters.clock },
    });
    // Files the sources receive meanwhile wait in their queues.
    const stopConsumer = await adapters.consumer.start(gated.handlers).catch(async (error) => {
      await sources.close();
      throw error;
    });

    const passes = createHousekeepingPasses(
      createHousekeeping(adapters, {
        log,
        metrics,
        ...(env.SPUR_STALE_QUEUED_SECONDS === undefined
          ? {}
          : { staleQueuedSeconds: env.SPUR_STALE_QUEUED_SECONDS }),
      }),
      log,
    );
    const housekeeping: HousekeepingTimers | undefined =
      options.housekeeping === false
        ? undefined
        : startHousekeepingSchedules(passes, log, adapters.clock);

    let stopping: Promise<void> | undefined;
    // After stop() the adapters are closing or closed, so a run-now pass is refused.
    const unlessStopped =
      (pass: () => ReturnType<LocalHousekeeping['every15m']>) =>
      (): ReturnType<LocalHousekeeping['every15m']> =>
        stopping === undefined
          ? pass()
          : Promise.reject(new SpurError('INTERNAL', 'The local worker has stopped'));
    return {
      runtime,
      runs,
      sources,
      housekeeping: {
        every15m: unlessStopped(passes.every15m),
        daily: unlessStopped(passes.daily),
      },
      stop() {
        stopping ??= (async () => {
          // Before the consumer stops, so no tick of this worker's tenants is queued after it.
          if (!owned) await removeSchedules(adapters, scheduleIds, log);
          await sources.close();
          await housekeeping?.stop();
          await passes.idle();
          gated.close();
          await stopConsumer();
          s3.destroy();
          if (owned) await runtime.close();
          else await runtime.indexer.idle();
        })();
        return stopping;
      },
    };
  } catch (error) {
    s3.destroy();
    if (owned) await runtime.close();
    else await removeSchedules(adapters, scheduleIds, log);
    throw error;
  }
}
