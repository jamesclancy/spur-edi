import {
  createApiKeysRepository,
  createAuditRepository,
  createBundlesRepository,
  createCodeListsRepository,
  createGrammarsRepository,
  createMappingsRepository,
  createMembersRepository,
  type Database,
} from '@spur/db';
import type { Principal, Sources } from '@spur/graphql';
import type { BlobStore, Clock, ConfigSnapshots, ScriptRuntime, TrackingStore } from '@spur/ports';
import { createQuickJsRuntime } from '@spur/script-runtime';
import { databaseAdminSource } from './admin.ts';
import { databaseBundlesSource } from './bundles.ts';
import { databaseCodeListsSource } from './code-lists.ts';
import { configPublisher } from './config-shared.ts';
import { trackingCountersSource } from './counters.ts';
import { databaseGrammarsSource } from './grammars.ts';
import { databaseMappingsSource, databaseMappingTestsSource } from './mappings.ts';

/**
 * The areas that read and write the real stores, per request principal (WP-505: members, keys,
 * audit and counters; WP-522: config bundles; WP-503: grammars, mappings and code lists). Areas left out
 * stay on the mock world until their work package lands.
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
  /** The mapping test bench's sandbox; a QuickJS runtime when absent (WP-202). */
  runtime?: ScriptRuntime;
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
  const publisher = configPublisher(deps);
  const codeListsRepo = createCodeListsRepository();
  const configArea = { db: deps.db, blobs: deps.blobs, clock: deps.clock, publisher };
  const grammarsRepo = createGrammarsRepository();
  const mappingsArea = {
    ...configArea,
    mappings: createMappingsRepository(),
    grammars: grammarsRepo,
    runtime: deps.runtime ?? createQuickJsRuntime(),
  };
  const grammars = {
    ...configArea,
    grammars: grammarsRepo,
    // Field rules of a sample are checked against the tenant's code lists (REQ-CL-002).
    codeLists: async (tx: Parameters<typeof codeListsRepo.list>[0]) =>
      Promise.all(
        (await codeListsRepo.list(tx)).map(async (l) => ({
          code: l.code,
          entries: Object.fromEntries(
            (await codeListsRepo.entries(tx, l.id)).map((e) => [e.key, e.values]),
          ),
        })),
      ),
  };
  return (principal) => ({
    admin: databaseAdminSource(repos, principal.tenantId, deps.clock),
    counters: trackingCountersSource(deps.tracking, principal.tenantId),
    bundles: databaseBundlesSource(bundles, principal.tenantId),
    grammars: databaseGrammarsSource(grammars, principal.tenantId),
    mappings: databaseMappingsSource(mappingsArea, principal),
    mappingTests: databaseMappingTestsSource(mappingsArea, principal.tenantId),
    codeLists: databaseCodeListsSource(
      { ...configArea, codeLists: codeListsRepo },
      principal.tenantId,
    ),
  });
}
