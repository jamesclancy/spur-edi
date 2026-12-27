import type { ChannelHealth } from '@spur/channels';
import { z } from 'zod';
import { CHANNELS, RUNS } from '../documents.ts';
import type { ApiClient } from '../local/api.ts';
import type { WorkerRun } from '../local/target.ts';
import { SetupError } from '../target.ts';

// `expect.runs` and `expect.channels` on the `aws` target (CR-065 section 6, WP-608g), through
// the API with the scenario tenant's key, as the local target reads them through the worker's
// stores: runs from `runs`, health from the channel fields of CR-065 decision point 2.

const DAY_MS = 86_400_000;
/** Pages of 100 read at most: far more runs than any scenario makes. */
const MAX_PAGES = 50;

const lower = z.string().transform((v) => v.toLowerCase());

const runsSchema = z.object({
  runs: z.object({
    pageInfo: z.object({ hasNextPage: z.boolean(), endCursor: z.string().nullish() }),
    edges: z.array(
      z.object({
        node: z.object({
          trigger: lower,
          status: lower,
          route: z.object({ code: z.string() }).nullish(),
        }),
      }),
    ),
  }),
});

/**
 * The tenant's runs started since one day before `startedAtMs` (the `artifacts` window), with
 * trigger, status and route code as the worker gives them (lower case, WP-004 vocabulary).
 */
export function apiRuns(api: ApiClient, startedAtMs: number): () => Promise<WorkerRun[]> {
  return async () => {
    const filter = { from: new Date(startedAtMs - DAY_MS).toISOString() };
    const out: WorkerRun[] = [];
    let after: string | undefined;
    for (let page = 0; page < MAX_PAGES; page++) {
      const { runs } = await api.request(
        RUNS,
        { filter, ...(after === undefined ? {} : { after }) },
        runsSchema,
      );
      for (const { node } of runs.edges) {
        out.push({
          trigger: node.trigger,
          status: node.status,
          ...(node.route == null ? {} : { route: node.route.code }),
        });
      }
      if (!runs.pageInfo.hasNextPage || runs.pageInfo.endCursor == null) return out;
      after = runs.pageInfo.endCursor;
    }
    throw new SetupError(`the tenant has more than ${MAX_PAGES * 100} runs`);
  };
}

const healthSchema = z.object({
  channels: z.array(
    z.object({
      id: z.string(),
      lastSuccessAt: z.string().nullish(),
      consecutiveFailures: z.number().int().nonnegative(),
      lastErrorCode: z.string().nullish(),
    }),
  ),
});

/** The health of the given channels from the channels document (CR-065 decision point 2). */
export function apiChannelHealth(
  api: ApiClient,
): (channelIds: readonly string[]) => Promise<Record<string, ChannelHealth>> {
  return async (channelIds) => {
    const { channels } = await api.request(CHANNELS, {}, healthSchema);
    const out: Record<string, ChannelHealth> = {};
    for (const c of channels) {
      if (!channelIds.includes(c.id)) continue;
      out[c.id] = {
        consecutiveFailures: c.consecutiveFailures,
        lastSuccessAt: c.lastSuccessAt ?? null,
        // The API does not expose it; `expect.channels` does not read it.
        lastFailureAt: null,
        lastErrorCode: c.lastErrorCode ?? null,
      };
    }
    return out;
  };
}
