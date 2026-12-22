import {
  createApiKeysRepository,
  createAuditRepository,
  createBundlesRepository,
  createMembersRepository,
  type Database,
} from '@spur/db';
import type { Principal, Sources } from '@spur/graphql';
import type { BlobStore, Clock, ConfigSnapshots, TrackingStore } from '@spur/ports';
import { databaseAdminSource } from './admin.ts';
import { databaseBundlesSource } from './bundles.ts';
import { trackingCountersSource } from './counters.ts';

/**
 * The areas that read and write the real stores, per request principal (WP-505: members, keys,
 * audit and counters; WP-522: config bundles). Areas left out stay on the mock world until their
 * work package lands.
 */
export function realSources(deps: {
  db: Database;
  tracking: Pick<
    TrackingStore,
    'listCounters' | 'getCounter' | 'resetCounter' | 'createRun' | 'addRunCounts' | 'completeRun'
  >;
  blobs: Pick<BlobStore, 'put' | 'presignGet' | 'get'>;
  /** Config snapshots an applied import publishes to (WP-012). */
  snapshots: ConfigSnapshots;
  clock: Clock;
  /** `SPUR_ENV`, recorded on exported bundles; `local` when absent. */
  sourceEnv?: string;
}): (principal: Principal) => Partial<Sources> {
  const repos = {
    db: deps.db,
    members: createMembersRepository(deps.db),
    apiKeys: createApiKeysRepository(),
    audit: createAuditRepository(deps.db),
  };
  const bundles = {
    db: deps.db,
    bundles: createBundlesRepository(),
    blobs: deps.blobs,
    clock: deps.clock,
    snapshots: deps.snapshots,
    tracking: deps.tracking,
    sourceEnv: deps.sourceEnv ?? 'local',
  };
  return (principal) => ({
    admin: databaseAdminSource(repos, principal.tenantId, deps.clock),
    counters: trackingCountersSource(deps.tracking, principal.tenantId),
    bundles: databaseBundlesSource(bundles, principal.tenantId),
  });
}
