import type { ReceiveSink } from '@spur/channels';
import type { SnapshotLoader } from '@spur/config-compiler';
import { type RunTrigger, SpurError } from '@spur/domain';
import type { Run } from '@spur/ports';
import { z } from 'zod';
import type { ReceiveDeps } from '../receive/index.ts';

/** What the run functions share. */
export interface RunContext {
  readonly deps: ReceiveDeps;
  readonly sink: ReceiveSink;
  readonly snapshots: SnapshotLoader;
}

/** Stored ids are lower case. */
export const idInput = z.uuid().toLowerCase();

/** Who asked for the run, for example a user id. It goes into artifact events. */
export const actorInput = z.string().min(1).max(200);

export const idsInput = z.array(idInput).min(1);

/** Validates an argument of a run function. */
export function parseArgument<T>(schema: z.ZodType<T>, value: unknown, what: string): T {
  const parsed = schema.safeParse(value);
  if (parsed.success) return parsed.data;
  throw new SpurError('CONFIG_INVALID', `Invalid ${what}`, {
    details: { issues: parsed.error.issues.map((i) => ({ path: i.path.join('.'), code: i.code })) },
  });
}

/** Creates a run, or returns the one that has this id: a starter that is repeated keeps its run. */
export function createRun(
  { deps: { adapters } }: RunContext,
  tenantId: string,
  run: { id: string; trigger: RunTrigger; routeId?: string | undefined; open?: true },
): Promise<Run> {
  const { id, trigger, routeId, open } = run;
  return adapters.tracking.createRun(tenantId, {
    id,
    trigger,
    startedAt: adapters.clock.now().toISOString(),
    ...(routeId === undefined ? {} : { routeId }),
    ...(open === undefined ? {} : { open }),
  });
}

/** The run as it is now. */
export async function currentRun({ deps }: RunContext, run: Run): Promise<Run> {
  return (await deps.adapters.tracking.getRun(run.tenantId, run.id)) ?? run;
}
