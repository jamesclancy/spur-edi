import type { ChannelRegistry, DestinationPolicy } from '@spur/channels';
import { compileTenantConfig, publishTenantConfig } from '@spur/config-compiler';
import {
  applyConfigImport,
  applyMappingExtras,
  type BundleEntities,
  type BundleEntityType,
  type BundleIds,
  type BundleMappingExtras,
  type BundlesRepository,
  type ConfigBundleRow,
  type Database,
  parseBundleEntities,
  splitMappingExtras,
  type TenantTx,
  type TransactionRunner,
  withTenant,
} from '@spur/db';
import {
  BUNDLE_MAX_BYTES,
  type BundleManifest,
  buildBundleArchive,
  type CronScheduler,
  isSpurError,
  newId,
  readBundleArchive,
  SpurError,
} from '@spur/domain';
import {
  type AuditEntry,
  type AuditWriter,
  apiError,
  type BaseLogger,
  BUNDLE_CONTENT_TYPE,
  type BundlesSource,
  bundleExportedAudit,
  bundleKey,
  bundleTypeOf,
  type ConfigBundleRec,
  type ConfigChangeRec,
  configDiff,
  createAuditLog,
  diffHashOf,
  forbidden,
  type ImportInvalid,
  type RecordAudit,
  type RunRec,
} from '@spur/graphql';
import type { BlobStore, Clock, ConfigSnapshots, Run, TrackingStore } from '@spur/ports';
import { sql } from 'drizzle-orm';
import {
  errorCodeOf,
  failImportRun,
  type ImportJob,
  type ImportRunner,
  importRunId,
  inlineImportRunner,
} from './bundle-import-runner.ts';
import {
  DRAFT_CHANGE_TYPE,
  deleteTestFiles,
  EMPTY_PLAN,
  ExtrasIds,
  type ExtrasPlan,
  planMappingExtras,
  storeTestFiles,
  TEST_CASE_CHANGE_TYPE,
} from './bundle-mapping-extras.ts';
import {
  mappingAuditImage,
  recompileBundleMappings,
  withPendingCompile,
  withStoredVersions,
} from './bundle-recompile.ts';
import { channelInputErrors } from './channels.ts';
import { compiledRules, tieErrors } from './config-shared.ts';
import { channelDestinationIssues } from './destinations.ts';
import { TEST_FILE_MAX_BYTES } from './mappings.ts';

export interface BundlesDeps {
  db: Database;
  bundles: BundlesRepository;
  /** `delete` removes the test files of an import that rolled back (backlog #314 review). */
  blobs: Pick<BlobStore, 'put' | 'presignGet' | 'get' | 'delete'>;
  clock: Clock;
  /** Where an applied import publishes the tenant's next config snapshot (WP-012). */
  snapshots: ConfigSnapshots;
  /** Where an applied import records its run (Q-076 point 3). */
  tracking: Pick<
    TrackingStore,
    'createRun' | 'getRun' | 'getRunCounts' | 'addRunCounts' | 'completeRun'
  >;
  /**
   * WP-720 (Q-750): where `applyConfigImport` starts the import once the hash checks out. When
   * absent, in this process after the response (`inline-after-response`).
   */
  runner?: ImportRunner;
  /**
   * WP-720: the audit rows of the asynchronous import, which runs outside any request. When
   * absent, the import writes no audit rows (unit tests of other paths).
   */
  audit?: AuditWriter;
  /** `SPUR_ENV` of this deployment, recorded as the bundle's `source_env`. */
  sourceEnv: string;
  /** The import's writes, compile check and publish; the real ones unless a test swaps them. */
  importer?: ConfigImporter;
  /**
   * The API's destination policy (REQ-SEC-012): a bundle channel it refuses is refused as a
   * channel saved through `upsertChannel` would be (REQ-CH-013). Off when absent.
   */
  destinations?: DestinationPolicy;
  /**
   * The API's channel registry (WP-401): every bundle channel's settings are checked with the
   * registered schema of its type and direction, as `upsertChannel` checks them (Q-587). Off when
   * absent, as in unit tests of other paths.
   */
  registry?: ChannelRegistry;
  /** What runs the poll schedules, which a bundle channel's cron must suit (WP-855). */
  cronScheduler?: CronScheduler;
  /** Where a test file that could not be deleted after a rollback is reported, by key only. */
  logger?: BaseLogger;
}

/** What an import does to the stores besides reading them. */
export interface ConfigImporter {
  apply: typeof applyConfigImport;
  /**
   * Compiles the tenant's configuration as `tx` sees it; throws CONFIG_INVALID. The real one
   * returns the compiled configuration, whose rules the ambiguity check reads (Q-262).
   */
  compile(tx: TenantTx, tenantId: string): Promise<unknown>;
  /** Publishes the tenant's next config snapshot (WP-012). */
  publish(tenantId: string): Promise<unknown>;
}

/** The real importer: repository writes, config compiler and snapshot publish. */
export function configImporter(
  deps: Pick<BundlesDeps, 'db' | 'snapshots' | 'clock'>,
): ConfigImporter {
  return {
    apply: applyConfigImport,
    // The nested transaction of compileTenantConfig is a savepoint of `tx`, so it sees the
    // import's writes; TenantTx has the `transaction` method TransactionRunner asks for.
    compile: (tx, tenantId) =>
      compileTenantConfig(tx as unknown as TransactionRunner, tenantId, deps.clock),
    publish: (tenantId) =>
      publishTenantConfig({ db: deps.db, snapshots: deps.snapshots, clock: deps.clock }, tenantId),
  };
}

/** The whole target configuration, to diff an import against. */
const ALL = {
  all: true,
  partnerIds: [],
  channelIds: [],
  routeIds: [],
  ruleIds: [],
  grammarIds: [],
  mappingIds: [],
  codeListIds: [],
};

interface LoadedBundle {
  manifest: BundleManifest;
  /** The entities the canonical diff compares: mappings without drafts or test files. */
  entities: BundleEntities;
  /** WP-537: drafts and test cases with files, by mapping code. */
  extras: BundleMappingExtras[];
}
interface ImportDiff {
  /** Every change, as the preview lists it and the diff hash covers it (Q-749: digests). */
  changes: ConfigChangeRec[];
  /** The entity changes `applyConfigImport` writes, mapping versions with their source. */
  entityChanges: ConfigChangeRec[];
  /** The drafts and test cases written after the entities (WP-537). */
  plan: ExtrasPlan;
  diffHash: string;
  ids: BundleIds;
  /** Ids for the mappings the import creates, which the test file keys already name. */
  mappingIds: ReadonlyMap<string, string>;
  /** CR-087: codes of the target's archived entities, which the import restores when it names them. */
  archived: ReadOnlyArchived;
}

type ReadOnlyArchived = Partial<Record<BundleEntityType, ReadonlySet<string>>>;

/**
 * CR-087, Q-964: a bundle entity whose code names an archived item of the target restores it.
 * The diff lists it as an update from `{ code, archived: true }`, so the preview says so.
 */
export function restoringChanges(
  changes: readonly ConfigChangeRec[],
  archived: ReadOnlyArchived,
): ConfigChangeRec[] {
  return changes.map((change) => {
    const type = bundleTypeOf(change.entityType);
    return change.action === 'create' && type !== undefined && archived[type]?.has(change.code)
      ? { ...change, action: 'update', before: { code: change.code, archived: true } }
      : change;
  });
}

/** Thrown to roll back the preview's trial apply. */
class TrialRollback extends Error {}

/** Thrown when the imported configuration would make two active rules tie (Q-262). */
class ImportTie extends Error {}

/**
 * The save-time destination check of CR-038 section 3 on the channels of a bundle, as
 * `upsertChannel` applies it through the settings schemas (REQ-CH-013). The bundle is refused
 * with CONFIG_INVALID naming the channel code and the field, never the value (REQ-CON-008).
 * With a registry, `bundleChannelSettingsFault` runs the whole schema check as well (Q-587).
 */
export function bundleChannelDestinationFault(
  policy: DestinationPolicy | undefined,
  changes: readonly ConfigChangeRec[],
): SpurError | undefined {
  const problems: string[] = [];
  for (const change of changes) {
    if (bundleTypeOf(change.entityType) !== 'channels') continue;
    const after = change.after as { type?: unknown; settings?: unknown } | null;
    if (after === null || typeof after !== 'object') continue;
    for (const issue of channelDestinationIssues(policy, after.type, after.settings)) {
      problems.push(`channels ${change.code} settings.${issue.path.join('.')}: ${issue.message}`);
    }
  }
  if (problems.length === 0) return undefined;
  return new SpurError('CONFIG_INVALID', problems.join('; '), { details: { problems } });
}

/**
 * Q-587: the settings of each channel a bundle creates or updates, checked with the registered
 * schema of its type and direction, its filename template and its schedule, as `upsertChannel`
 * checks them.
 * Refused with CONFIG_INVALID naming the channel code and each field, never a value
 * (REQ-CON-008); preview answers it as BAD_USER_INPUT and apply as a CONFIG_INVALID UserError.
 */
export function bundleChannelSettingsFault(
  registry: ChannelRegistry | undefined,
  changes: readonly ConfigChangeRec[],
  cronScheduler?: CronScheduler,
): SpurError | undefined {
  if (registry === undefined) return undefined;
  const problems: string[] = [];
  for (const change of changes) {
    if (bundleTypeOf(change.entityType) !== 'channels') continue;
    const after = change.after as Record<string, unknown> | null;
    if (after === null || typeof after !== 'object') continue;
    const input = {
      type: after.type as string,
      direction: after.direction as 'in' | 'out',
      // Parsed with the base schema already; the type's own schema decides here.
      settings: after.settings as Record<string, unknown>,
      filenameTemplate: (after.filenameTemplate ?? null) as string | null,
      scheduleCron: (after.scheduleCron ?? null) as string | null,
      timezone: (after.timezone ?? null) as string | null,
    };
    for (const error of channelInputErrors(registry, input, cronScheduler)) {
      // `['input', 'settings', 'host']` names `settings.host` of the channel.
      problems.push(
        `channels ${change.code} ${(error.field ?? []).slice(1).join('.')}: ${error.message}`,
      );
    }
  }
  if (problems.length === 0) return undefined;
  return new SpurError('CONFIG_INVALID', problems.join('; '), { details: { problems } });
}

/** What the run error adds when an import that stored test files rolled back. */
export function rolledBackNote(stored: number, undeleted: number): string {
  if (stored === 0) return 'the import was rolled back';
  if (undeleted === 0) {
    return `the import was rolled back and the ${stored} test files it stored were deleted`;
  }
  return `the import was rolled back; ${undeleted} of the ${stored} test files it stored could not be deleted`;
}

/** A bundle fault as the API returns it. */
const asInvalid = (error: unknown): ImportInvalid | null => {
  if (error instanceof ImportTie) return { invalid: error.message, code: 'AMBIGUOUS_TRANSLATION' };
  return isBundleFault(error) ? { invalid: error.message } : null;
};

/** Catalogue codes that mean the bundle, not the server, is at fault. */
// SPEC-Q-217 (point 5): bundle faults become `{ invalid }` (BAD_USER_INPUT at preview, a
// CONFIG_INVALID UserError at apply); anything else stays a server error.
const isBundleFault = (error: unknown): error is Error =>
  isSpurError(error) && (error.code === 'CONFIG_INVALID' || error.code === 'GRAMMAR_INVALID');

async function readAll(stream: AsyncIterable<unknown>, limit: number): Promise<Uint8Array | null> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of stream) {
    const bytes = Buffer.from(chunk as Uint8Array);
    size += bytes.byteLength;
    if (size > limit) return null;
    chunks.push(bytes);
  }
  return new Uint8Array(Buffer.concat(chunks));
}

const toBundle = (row: ConfigBundleRow): ConfigBundleRec => ({
  id: row.id,
  version: row.version,
  manifest: row.manifest,
  sourceEnv: row.sourceEnv,
  createdById: row.createdBy,
  createdAt: row.createdAt.toISOString(),
});

/**
 * Config bundles over Postgres and the BlobStore for one request's tenant (WP-522). Every call
 * runs in a `withTenant` transaction, so row-level security keeps it to that tenant
 * (REQ-SEC-001).
 */
export function databaseBundlesSource(deps: BundlesDeps, tenantId: string | null): BundlesSource {
  const { db, bundles, blobs, clock } = deps;
  const runner =
    deps.runner ??
    inlineImportRunner((job) => executeImport(deps, job), {
      ...(deps.logger ? { logger: deps.logger } : {}),
    });
  const tenant = (): string => {
    if (tenantId === null) throw forbidden('Choose a tenant first');
    return tenantId;
  };
  const source: BundlesSource = {
    list: () => withTenant(db, tenant(), async (tx) => (await bundles.list(tx)).map(toBundle)),
    exportConfig: (scope, createdById, record) =>
      withTenant(db, tenant(), async (tx) => {
        const read = await bundles.readConfig(tx, tenant(), scope);
        if (!read.ok) return { missing: read.missing };
        const id = newId(clock);
        const createdAt = clock.now();
        const { bytes, manifest } = buildBundleArchive(
          read.entities,
          {
            bundleId: id,
            sourceTenant: read.tenantSlug,
            sourceEnv: deps.sourceEnv,
            exportedAt: createdAt.toISOString(),
            scope: scope.all ? 'all' : 'selected',
          },
          // WP-522c, Q-380 point 2: the manifest says which partners lost a dangling leg.
          { danglingAckLegs: read.danglingAckLegs },
        );
        const version = await bundles.nextVersion(tx, tenant());
        const blobKey = bundleKey(tenant(), id);
        // REQ-BLOB-001: one new object per bundle; the row commits only after it is stored.
        await blobs.put(blobKey, bytes, {
          tenantId: tenant(),
          artifactId: id,
          contentType: BUNDLE_CONTENT_TYPE,
        });
        const row = await bundles.insert(tx, tenant(), {
          id,
          version,
          manifest,
          blobKey,
          sourceEnv: deps.sourceEnv,
          createdBy: createdById,
          createdAt,
        });
        const bundle = toBundle(row);
        await record(bundleExportedAudit(bundle), tx);
        return { bundle };
      }),
    async downloadUrl(bundle, ttlSeconds) {
      const row = await withTenant(db, tenant(), (tx) => bundles.get(tx, bundle.id));
      if (row === null) throw apiError('NOT_FOUND', `ConfigBundle ${bundle.id} not found`);
      return blobs.presignGet(row.blobKey, ttlSeconds);
    },
    async previewImport(uploadKey) {
      const steps = importSteps(deps, tenant());
      // WP-720 deliverable 4 (Q-750 point 2): no recompile; apply's run reports compile faults.
      const loaded = await steps.load(uploadKey, 'pending');
      if ('invalid' in loaded) return loaded;
      try {
        return await withTenant(db, tenant(), async (tx) => {
          const diff = await steps.diffIn(tx, loaded, new ExtrasIds(() => newId(deps.clock)));
          const { changes, diffHash } = diff;
          // A trial apply and compile, rolled back, so the preview reports what apply would
          // refuse (unknown references, invalid settings, a configuration that cannot compile).
          // Its test case rows name keys that are never stored, and its mapping versions hold
          // PENDING_COMPILE, never stored either.
          await tx
            .transaction(async (trial) => {
              await steps.applyIn(trial, diff, deps.clock.now());
              throw new TrialRollback();
            })
            .catch((error: unknown) => {
              if (!(error instanceof TrialRollback)) throw error;
            });
          return { diffHash, changes };
        });
      } catch (error) {
        const invalid = asInvalid(error);
        if (invalid !== null) return invalid;
        throw error;
      }
    },
    // WP-720 (Q-750 point 1): the hash is checked and the run created here; the recompile and the
    // import transaction run in `executeImport`, started through the runner.
    async applyImport(uploadKey, expectedDiffHash, actorId) {
      const tenantId = tenant();
      // AC3: the same upload applied again with the same hash answers the first run.
      const runId = importRunId(tenantId, uploadKey, expectedDiffHash);
      const existing = await deps.tracking.getRun(tenantId, runId);
      if (existing !== null) return { run: await runRecordOf(existing), published: true };
      const steps = importSteps(deps, tenantId);
      const loaded = await steps.load(uploadKey, 'pending');
      if ('invalid' in loaded) return loaded;
      let diffHash: string;
      try {
        const ids = new ExtrasIds(() => newId(deps.clock));
        diffHash = (await withTenant(db, tenantId, (tx) => steps.diffIn(tx, loaded, ids))).diffHash;
      } catch (error) {
        const invalid = asInvalid(error);
        if (invalid !== null) return invalid;
        throw error;
      }
      if (diffHash !== expectedDiffHash) return { stale: true };
      // AC3: only the call that creates the run starts the import. Applies of one upload and hash
      // are serialized on the run id: `createRun` returns the run another call created, and the
      // start time cannot tell the two apart when both read the same millisecond.
      const { run, created } = await withTenant(db, tenantId, async (tx) => {
        await lockImportRun(tx, runId);
        const found = await deps.tracking.getRun(tenantId, runId);
        if (found !== null) return { run: found, created: false };
        const startedAt = deps.clock.now().toISOString();
        const fresh = await deps.tracking.createRun(tenantId, {
          id: runId,
          trigger: 'manual',
          startedAt,
        });
        return { run: fresh, created: true };
      });
      if (!created) return { run: await runRecordOf(run), published: true };
      const job: ImportJob = { tenantId, runId, uploadKey, expectedDiffHash, actorId };
      let started: 'started' | 'done';
      try {
        started = await runner.start(job);
      } catch (error) {
        deps.logger?.error('bundle_import.not_started', { runId, code: errorCodeOf(error) });
        await failImportRun(deps.tracking, deps.clock, tenantId, runId);
        started = 'done';
      }
      const current = started === 'done' ? await deps.tracking.getRun(tenantId, runId) : null;
      return { run: await runRecordOf(current ?? run), published: true };
    },
  };
  return source;

  async function runRecordOf(run: Run): Promise<RunRec> {
    return {
      id: run.id,
      trigger: run.trigger,
      status: run.status,
      routeId: null,
      startedAt: run.startedAt,
      endedAt: run.endedAt ?? null,
      counts: await deps.tracking.getRunCounts(tenant(), run.id),
    };
  }
}

/** Namespace of the transaction lock that serializes the applies of one import run (AC3). */
const IMPORT_RUN_LOCK_NAMESPACE = 'spur:config-bundle:import-run:';

/** Holds the import run id until the transaction ends, so one apply at a time checks the run. */
async function lockImportRun(tx: TenantTx, runId: string): Promise<void> {
  const key = IMPORT_RUN_LOCK_NAMESPACE + runId.toLowerCase();
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${key}, 0))`);
}

/** The outcome of one asynchronous import, before its run is completed. */
type ImportOutcome = { applied: number } & (
  | { status: 'ok' }
  /** `code` when the fault is not CONFIG_INVALID, such as AMBIGUOUS_TRANSLATION (Q-262). */
  | { status: 'error'; reason: string; code?: string }
);

/** The run error of an import whose diff changed between the apply and the import lock. */
export const STALE_IMPORT_REASON =
  'The configuration changed since the preview; preview the bundle again';
/** The run error of an import that committed but could not publish its snapshot (SPEC-Q-217). */
export const UNPUBLISHED_IMPORT_REASON =
  'The import was applied, but its configuration snapshot could not be published; preview and apply again to publish';
/** The run error of an import that failed on the server; the cause is logged by code. */
export const FAILED_IMPORT_REASON = 'The import failed on the server';

/**
 * The asynchronous part of `applyConfigImport` (WP-720, Q-750): loads and recompiles the staged
 * bundle, stores its test files, applies it in one tenant transaction under the import lock when
 * the diff still hashes to the expected value, audits it as the admin who applied it, publishes
 * one snapshot and completes the run, `ok` or `error`. The reason of an `error` goes to an audit
 * entry of the run and to the log (Q-898); it names entities and fields, never content
 * (REQ-CON-008). A run that is no longer running is left alone, so a repeated job does nothing.
 */
export async function executeImport(deps: BundlesDeps, job: ImportJob): Promise<void> {
  const { tenantId, runId } = job;
  const run = await deps.tracking.getRun(tenantId, runId);
  if (run === null || run.status !== 'running') return;
  const record: RecordAudit = (entry, tx) =>
    deps.audit === undefined
      ? Promise.resolve()
      : createAuditLog({
          principal: { kind: 'user', userId: job.actorId, tenantId, role: 'admin' },
          clock: deps.clock,
          writer: deps.audit,
        }).record(entry, { tx });
  let outcome: ImportOutcome;
  try {
    outcome = await importOnce(deps, job, record);
  } catch (error) {
    deps.logger?.error('bundle_import.failed', { runId, code: errorCodeOf(error) });
    outcome = { status: 'error', applied: 0, reason: FAILED_IMPORT_REASON };
  }
  if (outcome.status === 'error') {
    deps.logger?.warn('bundle_import.refused', { runId, reason: outcome.reason });
    // Q-898: Run has no message field, so the reason is audited on the run.
    await record(failedImportAudit(job, outcome.reason, outcome.code)).catch((error: unknown) => {
      deps.logger?.error('bundle_import.audit_failed', { runId, code: errorCodeOf(error) });
    });
  }
  if (outcome.applied > 0) {
    await deps.tracking.addRunCounts(tenantId, runId, 0, { ok: outcome.applied });
  }
  await deps.tracking.completeRun(tenantId, runId, {
    status: outcome.status,
    endedAt: deps.clock.now().toISOString(),
  });
}

/** One import, as WP-719 applied it inside the request, with its faults as an outcome. */
async function importOnce(
  deps: BundlesDeps,
  job: ImportJob,
  record: RecordAudit,
): Promise<ImportOutcome> {
  const { tenantId, runId, uploadKey, expectedDiffHash, actorId } = job;
  const { db, bundles, blobs } = deps;
  const importer = deps.importer ?? configImporter(deps);
  const steps = importSteps(deps, tenantId);
  const loaded = await steps.load(uploadKey, 'compile');
  if ('invalid' in loaded) return { status: 'error', applied: 0, reason: loaded.invalid };
  const startedAt = deps.clock.now();
  const extrasIds = new ExtrasIds(() => newId(deps.clock));
  // The test file keys this import stored, deleted again if the transaction rolls back.
  const stored: string[] = [];
  let applied: number;
  try {
    if (loaded.extras.length > 0) {
      // WP-537, REQ-BLOB-001: test files are stored before the transaction whose rows name
      // them, and only for a bundle the preview's hash still describes, so a refused or
      // stale import stores none. The transaction plans again with the same ids and keys.
      const before = await withTenant(db, tenantId, (tx) => steps.diffIn(tx, loaded, extrasIds));
      if (before.diffHash !== expectedDiffHash) {
        return { status: 'error', applied: 0, reason: STALE_IMPORT_REASON };
      }
      await storeTestFiles(blobs, tenantId, before.plan, stored);
    }
    const outcome = await withTenant<{ stale: true } | { applied: number }>(
      db,
      tenantId,
      async (tx) => {
        await bundles.lockImport(tx, tenantId);
        const diff = await steps.diffIn(tx, loaded, extrasIds);
        const { changes, diffHash } = diff;
        if (diffHash !== expectedDiffHash) return { stale: true as const };
        const written = await steps.applyIn(tx, diff, startedAt, actorId);
        for (const { change, entityId, table } of written) {
          // REQ-CON-008: a mapping is audited without its source and scripts (WP-538).
          const image = bundleTypeOf(change.entityType) === 'mappings' ? mappingAuditImage : same;
          await record(
            {
              action: 'applyConfigImport',
              entityType: table,
              entityId,
              before: image(change.before as Record<string, unknown> | null),
              after: image(change.after as Record<string, unknown> | null),
            },
            tx,
          );
        }
        await record(importAudit(runId, uploadKey, diffHash, loaded.manifest, changes), tx);
        return { applied: written.length };
      },
    );
    if ('stale' in outcome) {
      // The transaction wrote nothing, so the files stored for it are deleted as well.
      if (stored.length === 0) return { status: 'error', applied: 0, reason: STALE_IMPORT_REASON };
      const undeleted = await deleteTestFiles(blobs, stored, deps.logger);
      const note = rolledBackNote(stored.length, undeleted.length);
      return { status: 'error', applied: 0, reason: `${STALE_IMPORT_REASON}; ${note}` };
    }
    applied = outcome.applied;
  } catch (error) {
    // Backlog #314 review: nothing names the stored test files once the transaction rolled
    // back, so they are deleted, as far as the store allows.
    const undeleted = await deleteTestFiles(blobs, stored, deps.logger);
    const invalid = asInvalid(error);
    if (invalid === null) throw error;
    const reason =
      stored.length === 0
        ? invalid.invalid
        : `${invalid.invalid}; ${rolledBackNote(stored.length, undeleted.length)}`;
    return {
      status: 'error',
      applied: 0,
      reason,
      ...(invalid.code === undefined ? {} : { code: invalid.code }),
    };
  }
  // WP-502 rule: one snapshot per mutation, after it commits.
  // SPEC-Q-217 (point 6): one snapshot per import, after it commits. A publish that fails ends
  // the run `error` for the audited import; previewing (now empty) and applying again publishes.
  try {
    await importer.publish(tenantId);
  } catch (error) {
    deps.logger?.error('bundle_import.publish_failed', { runId, code: errorCodeOf(error) });
    return { status: 'error', applied, reason: UNPUBLISHED_IMPORT_REASON };
  }
  return { status: 'ok', applied };
}

/** The load, diff and writes of an import into one tenant, shared by preview, apply and import. */
function importSteps(deps: BundlesDeps, tenantId: string) {
  const { bundles, blobs } = deps;
  const importer = deps.importer ?? configImporter(deps);
  return { load, diffIn, applyIn };

  /**
   * Reads and checks the staged bundle; never trusts its content (REQ-SEC-003). `compile` runs
   * the WP-538 recompile; `pending` only stands in for it (WP-720, Q-750 point 2).
   */
  async function load(
    uploadKey: string,
    mode: 'compile' | 'pending',
  ): Promise<LoadedBundle | ImportInvalid> {
    let bytes: Uint8Array | null;
    try {
      bytes = await readAll(await blobs.get(uploadKey), BUNDLE_MAX_BYTES);
    } catch (error) {
      if (isSpurError(error) && error.code === 'NOT_FOUND') {
        return { invalid: 'Nothing was uploaded at this key' };
      }
      throw error;
    }
    if (bytes === null) return { invalid: 'The bundle is too large' };
    const read = readBundleArchive(bytes);
    if (!read.ok) return { invalid: read.message };
    try {
      const parsed = parseBundleEntities(read.content, { testFileMaxBytes: TEST_FILE_MAX_BYTES });
      // WP-538, Q-655: every mapping version and draft is compiled from its source and carries
      // that compile from here on, so the diff, the hash and the writes never hold the bundle's
      // script. The import compiles, outside any transaction; preview and the apply request
      // carry PENDING_COMPILE, whose images and hash are the same (Q-897).
      const recompiled =
        mode === 'compile' ? await recompileBundleMappings(parsed) : withPendingCompile(parsed);
      const { core, extras } = splitMappingExtras(recompiled);
      return { manifest: read.manifest, entities: core, extras };
    } catch (error) {
      if (isBundleFault(error)) return { invalid: error.message };
      throw error;
    }
  }

  async function diffIn(
    tx: TenantTx,
    loaded: LoadedBundle,
    extrasIds: ExtrasIds,
  ): Promise<ImportDiff> {
    const target = await bundles.readConfig(tx, tenantId, ALL);
    if (!target.ok) throw new Error('readConfig of the whole tenant reported missing ids');
    // SPEC-Q-660: a version the target holds with the same source is compared as stored.
    const entities = withStoredVersions(loaded.entities, target.entities);
    const entityChanges = restoringChanges(
      configDiff(entities, target.entities, loaded.manifest.scope),
      target.archived ?? {},
    );
    // Q-587: checked with the diff, so preview and apply refuse the bundle whatever hash the
    // apply names, and before any test file is stored.
    const unfit = bundleChannelSettingsFault(deps.registry, entityChanges, deps.cronScheduler);
    if (unfit !== undefined) throw unfit;
    const plan =
      loaded.extras.length === 0
        ? EMPTY_PLAN
        : await planMappingExtras(tx, {
            tenantId,
            bundleId: loaded.manifest.bundleId,
            extras: loaded.extras,
            target,
            blobs,
            ids: extrasIds,
          });
    // Q-749: the preview lists mapping versions by source digest, never source or script, and
    // the hash covers what it lists. WP-537: the drafts and test cases follow the entity changes.
    const listed = entityChanges.map(previewChange);
    const changes = plan.changes.length === 0 ? listed : [...listed, ...plan.changes];
    return {
      changes,
      entityChanges,
      plan,
      diffHash: diffHashOf(changes),
      ids: target.ids,
      mappingIds: extrasIds.mappings,
      archived: target.archived ?? {},
    };
  }

  /** Writes the changes and compiles the result, so a configuration that cannot compile fails. */
  async function applyIn(tx: TenantTx, diff: ImportDiff, now: Date, actorId = SYSTEM_ACTOR) {
    const { ids, entityChanges: changes, plan } = diff;
    const refused = bundleChannelDestinationFault(deps.destinations, changes);
    if (refused !== undefined) throw refused;
    const byKey = new Map<string, ConfigChangeRec>();
    const imports = changes.map((change) => {
      const type = bundleTypeOf(change.entityType);
      if (type === undefined) throw new Error(`Unknown entity type ${change.entityType}`);
      byKey.set(`${type}/${change.code}`, change);
      return {
        type,
        code: change.code,
        action: change.action,
        after: change.after as Record<string, unknown> | null,
      };
    });
    const options = {
      actorId,
      now,
      newId: () => newId(deps.clock),
      ...(diff.mappingIds.size === 0 ? {} : { mappingIds: diff.mappingIds }),
      archived: diff.archived,
    };
    const written = await importer.apply(tx, tenantId, ids, imports, options);
    const extras =
      plan.changes.length === 0 ? [] : await applyMappingExtras(tx, tenantId, ids, plan, options);
    const compiled = compiledRules(await importer.compile(tx, tenantId));
    // Q-262: an import that would make two active rules tie is refused like any bad bundle.
    const ties = compiled === undefined ? [] : tieErrors(compiled, ['uploadKey']);
    if (ties.length > 0) throw new ImportTie(ties.map((t) => t.message).join('; '));
    const extraChange = new Map(plan.changes.map((c) => [`${c.entityType}/${c.code}`, c]));
    return [
      ...written.map((w) => ({
        change: byKey.get(`${w.type}/${w.code}`) as ConfigChangeRec,
        entityId: w.entityId,
        table: w.table,
      })),
      // WP-537, REQ-API-008: the audit entry of a draft or test case is its change: hashes and
      // sizes, never the source or the files (REQ-CON-008).
      ...extras.map((x) => ({
        change: extraChange.get(
          x.name === undefined
            ? `${DRAFT_CHANGE_TYPE}/${x.mapping}`
            : `${TEST_CASE_CHANGE_TYPE}/${x.mapping}/${x.name}`,
        ) as ConfigChangeRec,
        entityId: x.entityId,
        table: x.table,
      })),
    ];
  }
}

/** The audit entry of an import whose run ended `error`, with the reason (Q-898). */
function failedImportAudit(job: ImportJob, reason: string, code = 'CONFIG_INVALID'): AuditEntry {
  return {
    action: 'applyConfigImport',
    entityType: 'run',
    entityId: job.runId,
    after: {
      uploadKey: job.uploadKey,
      diffHash: job.expectedDiffHash,
      status: 'error',
      code,
      reason,
    },
  };
}

const same = <T>(value: T): T => value;

/** A change as the preview lists it and the diff hash covers it (Q-749). */
// Q-749
function previewChange(change: ConfigChangeRec): ConfigChangeRec {
  if (bundleTypeOf(change.entityType) !== 'mappings') return change;
  const image = (v: unknown) =>
    mappingAuditImage(v as Record<string, unknown> | null) as ConfigChangeRec['after'];
  return { ...change, before: image(change.before), after: image(change.after) };
}

/** Created-by of mapping versions in the preview's trial apply, which is always rolled back. */
const SYSTEM_ACTOR = '00000000-0000-0000-0000-000000000000';

/** The summary audit entry of an applied import (REQ-API-008): never the bundle content. */
function importAudit(
  runId: string,
  uploadKey: string,
  diffHash: string,
  manifest: BundleManifest,
  changes: readonly ConfigChangeRec[],
) {
  const counts = { create: 0, update: 0, delete: 0 };
  for (const change of changes) counts[change.action] += 1;
  return {
    action: 'applyConfigImport',
    entityType: 'run',
    entityId: runId,
    after: {
      uploadKey,
      diffHash,
      bundleId: manifest.bundleId,
      sourceTenant: manifest.sourceTenant,
      sourceEnv: manifest.sourceEnv,
      scope: manifest.scope,
      changes: counts,
    },
  };
}
