import { type CounterRec, type CountersSource, forbidden } from '@spur/graphql';
import type { TrackingStore } from '@spur/ports';

/**
 * Pages read per `counters` query; a tenant with more counters should narrow the prefix.
 * SPEC-Q-213: past the cap the listing stops and reports `truncated`.
 */
export const MAX_COUNTER_PAGES = 20;

/**
 * Counters over the tracking store for one request's tenant (WP-505, REQ-CNT-002). Keys carry
 * the tenant id, built only in the tracking package (REQ-SEC-001).
 */
export function trackingCountersSource(
  tracking: Pick<TrackingStore, 'listCounters' | 'getCounter' | 'resetCounter'>,
  tenantId: string | null,
): CountersSource {
  const tenant = () => {
    if (tenantId === null) throw forbidden('Choose a tenant first');
    return tenantId;
  };
  return {
    async list(prefix) {
      const found: CounterRec[] = [];
      let cursor: string | undefined;
      // SPEC-Q-024: listCounters scans the table; every role reads (Q-225), capped above.
      for (let page = 0; page < MAX_COUNTER_PAGES; page += 1) {
        const result = await tracking.listCounters(
          tenant(),
          prefix,
          cursor === undefined ? {} : { cursor },
        );
        for (const c of result.items) found.push({ key: c.key, value: c.value.toString() });
        cursor = result.cursor;
        if (cursor === undefined) break;
      }
      return { counters: found, truncated: cursor !== undefined };
    },
    async get(key) {
      const value = await tracking.getCounter(tenant(), key);
      return value === null ? null : { key, value: value.toString() };
    },
    reset: async (key, value) => tracking.resetCounter(tenant(), key, value),
  };
}
