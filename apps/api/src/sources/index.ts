import {
  createApiKeysRepository,
  createAuditRepository,
  createMembersRepository,
  type Database,
} from '@spur/db';
import type { Principal, Sources } from '@spur/graphql';
import type { Clock, TrackingStore } from '@spur/ports';
import { databaseAdminSource } from './admin.ts';
import { trackingCountersSource } from './counters.ts';

/**
 * The areas that read and write the real stores, per request principal (WP-505: members, keys,
 * audit and counters). Areas left out stay on the mock world until their work package lands.
 */
export function realSources(deps: {
  db: Database;
  tracking: Pick<TrackingStore, 'listCounters' | 'getCounter' | 'resetCounter'>;
  clock: Clock;
}): (principal: Principal) => Partial<Sources> {
  const repos = {
    db: deps.db,
    members: createMembersRepository(deps.db),
    apiKeys: createApiKeysRepository(),
    audit: createAuditRepository(deps.db),
  };
  return (principal) => ({
    admin: databaseAdminSource(repos, principal.tenantId, deps.clock),
    counters: trackingCountersSource(deps.tracking, principal.tenantId),
  });
}
