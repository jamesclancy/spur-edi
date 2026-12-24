import { publishTenantConfig } from '@spur/config-compiler';
import type { Database } from '@spur/db';
import type { LogSink } from '@spur/engine';
import type { Artifact, Clock, SearchIndex, TrackingStore } from '@spur/ports';
import { type LocalRuntime, startLocalWorker } from '@spur/worker/local';
import type { TenantWorker } from './target.ts';

export interface WorkerStarterOptions {
  env: Record<string, string | undefined>;
  db: Database;
  log: LogSink;
  /** A runtime shared with other processes in this one (tests); default built from `env`. */
  runtime?: LocalRuntime;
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

/**
 * Starts the WP-310 local worker for one scenario tenant (SPEC-Q-287 point 1). It publishes the
 * tenant's snapshot first, compiled from PostgreSQL after the secrets are stored, so the channels
 * carry their secret references; the handlers are those of `pnpm dev` (REQ-ARC-005).
 */
export function localWorkerStarter(options: WorkerStarterOptions) {
  return async (tenantId: string): Promise<TenantWorker> => {
    const worker = await startLocalWorker(
      { ...options.env, SPUR_WORKER_TENANTS: tenantId },
      {
        log: options.log,
        metrics: () => {},
        ...(options.runtime === undefined ? {} : { runtime: options.runtime }),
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
    return {
      stop: () => worker.stop(),
      artifacts: () => tenantArtifacts(worker.runtime.adapters, tenantId),
    };
  };
}
