import { publishTenantConfig } from '@spur/config-compiler';
import type { Database } from '@spur/db';
import { type LogSink, scheduleIdOf } from '@spur/engine';
import type {
  AdapterSet,
  Artifact,
  Clock,
  JobQueue,
  ScheduleStore,
  SearchIndex,
  TrackingStore,
} from '@spur/ports';
import { buildLocalRuntime, type LocalRuntime, startLocalWorker } from '@spur/worker/local';
import { tenantSweeps } from '../clock.ts';
import type { TenantWorker } from './target.ts';

/**
 * The clock control of a scenario's worker (WP-314o, CR-037 decision point 2): the runtime is
 * built on `clock`, its queue wrapped by `queue`, and its housekeeping sweeps kept on the tenant.
 */
export interface WorkerControl {
  clock: Clock;
  queue(inner: JobQueue): JobQueue;
}

export interface WorkerStarterOptions {
  env: Record<string, string | undefined>;
  db: Database;
  log: LogSink;
  /** A runtime shared with other processes in this one (tests); default built from `env`. */
  runtime?: LocalRuntime;
  /** Ignored with `runtime`. */
  control?: WorkerControl;
}

/** The runtime of a controlled worker: built here, so it is closed here too. */
async function controlledRuntime(
  options: WorkerStarterOptions,
  control: WorkerControl,
  tenantId: string,
): Promise<LocalRuntime> {
  const runtime = await buildLocalRuntime(
    options.env.SPUR_RUNTIME === 'memory' ? 'memory' : 'local',
    options.env,
    { logger: options.log, clock: control.clock },
  );
  const { adapters } = runtime;
  return {
    ...runtime,
    adapters: {
      ...adapters,
      queue: control.queue(adapters.queue),
      tracking: tenantSweeps(adapters.tracking, tenantId),
    },
  };
}

const DAY_MS = 86_400_000;

/**
 * Every artifact of a tenant (format "expect.artifacts": read through the tracking store). The
 * search index finds them; each is then read again from the tracking store, and the lineage below
 * it walked there too, so states are current and artifacts the index has not caught up with yet
 * are still seen.
 */
export async function tenantArtifacts(
  deps: { search: SearchIndex; tracking: TrackingStore; clock: Clock },
  tenantId: string,
): Promise<Artifact[]> {
  const now = deps.clock.now().getTime();
  const filter = {
    from: new Date(now - DAY_MS).toISOString(),
    to: new Date(now + DAY_MS).toISOString(),
  };
  const ids: string[] = [];
  let after: string | undefined;
  do {
    const page = await deps.search.query(tenantId, filter, {
      first: 100,
      ...(after === undefined ? {} : { after }),
    });
    ids.push(...page.items.map((d) => d.id));
    after = page.hasNextPage ? page.endCursor : undefined;
  } while (after !== undefined);

  const found = new Map<string, Artifact>();
  const queue = [...ids];
  while (queue.length > 0) {
    const id = queue.shift() as string;
    if (found.has(id)) continue;
    const artifact = await deps.tracking.getArtifact(tenantId, id);
    if (artifact === null) continue;
    found.set(id, artifact);
    let cursor: string | undefined;
    do {
      const page = await deps.tracking.listChildren(
        tenantId,
        id,
        cursor === undefined ? {} : { cursor },
      );
      queue.push(...page.items.map((l) => l.childId));
      cursor = page.cursor;
    } while (cursor !== undefined);
  }
  return [...found.values()];
}

/** The part of the runtime that `removeTenantSchedules` reads and changes. */
export interface TenantScheduleDeps {
  schedules: Pick<ScheduleStore, 'remove'>;
  configSnapshots: {
    current(tenantId: string): Promise<{ channels: readonly { id: string; direction: string }[] }>;
  };
}

/**
 * Removes the poll schedules of a tenant's inbound channels. `startLocalWorker` adds them to the
 * runtime's scheduler, and its `stop` closes the scheduler only with a runtime it owns. On a shared
 * runtime a finished scenario's channels would keep polling every tick and take the ingest slots
 * from the next scenario's worker (WP-314b: the last scenario of a run was never polled).
 */
export async function removeTenantSchedules(
  adapters: TenantScheduleDeps,
  tenantId: string,
): Promise<void> {
  const config = await adapters.configSnapshots.current(tenantId);
  for (const channel of config.channels) {
    if (channel.direction === 'in') {
      await adapters.schedules.remove(scheduleIdOf(tenantId, channel.id));
    }
  }
}

/**
 * Starts the WP-310 local worker for one scenario tenant (SPEC-Q-287 point 1). It publishes the
 * tenant's snapshot first, compiled from PostgreSQL after the secrets are stored, so the channels
 * carry their secret references; the handlers are those of `pnpm dev` (REQ-ARC-005).
 */
export function localWorkerStarter(options: WorkerStarterOptions) {
  return async (
    tenantId: string,
  ): Promise<TenantWorker & { adapters: Pick<AdapterSet, 'tracking' | 'clock'> }> => {
    const control = options.runtime === undefined ? options.control : undefined;
    const owned =
      control === undefined ? undefined : await controlledRuntime(options, control, tenantId);
    const runtime = options.runtime ?? owned;
    let worker: Awaited<ReturnType<typeof startLocalWorker>>;
    try {
      worker = await startLocalWorker(
        { ...options.env, SPUR_WORKER_TENANTS: tenantId },
        {
          log: options.log,
          metrics: () => {},
          ...(runtime === undefined ? {} : { runtime }),
          publishSnapshots: async (adapters, tenants) => {
            for (const id of tenants) {
              await publishTenantConfig(
                { db: options.db, snapshots: adapters.configSnapshots, clock: adapters.clock },
                id,
              );
            }
          },
        },
      );
    } catch (error) {
      await owned?.close().catch(() => {});
      throw error;
    }
    return {
      async stop() {
        try {
          // A shared runtime outlives the worker, and so would the tenant's schedules.
          if (options.runtime !== undefined) {
            await removeTenantSchedules(worker.runtime.adapters, tenantId);
          }
        } finally {
          await worker.stop();
          await owned?.close();
        }
      },
      artifacts: () => tenantArtifacts(worker.runtime.adapters, tenantId),
      // WP-314o: the 15-minute pass now, on the worker's clock (CR-037 section 12).
      housekeeping: async () => {
        await worker.housekeeping.every15m();
      },
      // WP-314n: the stores an `mdn` fault records the stub's MDN with (as2-mdn.ts).
      adapters: worker.runtime.adapters,
    };
  };
}
