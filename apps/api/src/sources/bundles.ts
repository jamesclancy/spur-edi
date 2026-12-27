import type { ChannelRegistry, DestinationPolicy } from '@spur/channels';
import { compileTenantConfig, publishTenantConfig } from '@spur/config-compiler';
import {
  applyConfigImport,
  applyMappingExtras,
  type BundleEntities,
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
  isSpurError,
  newId,
  readBundleArchive,
  SpurError,
} from '@spur/domain';
import {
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
  diffHashOf,
  forbidden,
  type ImportInvalid,
  type RunRec,
} from '@spur/graphql';
import type { BlobStore, Clock, ConfigSnapshots, TrackingStore } from '@spur/ports';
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
  tracking: Pick<TrackingStore, 'createRun' | 'addRunCounts' | 'completeRun'>;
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
 * schema of its type and direction, and its filename template, as `upsertChannel` checks them.
 * Refused with CONFIG_INVALID naming the channel code and each field, never a value
 * (REQ-CON-008); preview answers it as BAD_USER_INPUT and apply as a CONFIG_INVALID UserError.
 */
export function bundleChannelSettingsFault(
  registry: ChannelRegistry | undefined,
  changes: readonly ConfigChangeRec[],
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
    };
    for (const error of channelInputErrors(registry, input)) {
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
  const importer = deps.importer ?? configImporter(deps);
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
      tenant();
      const loaded = await load(uploadKey);
      if ('invalid' in loaded) return loaded;
      try {
        return await withTenant(db, tenant(), async (tx) => {
          const diff = await diffIn(tx, loaded, new ExtrasIds(() => newId(deps.clock)));
          const { changes, diffHash } = diff;
          // A trial apply and compile, rolled back, so the preview reports what apply would
          // refuse (unknown references, invalid settings, a configuration that cannot compile).
          // Its test case rows name keys that are never stored.
          await tx
            .transaction(async (trial) => {
              await applyIn(trial, diff, deps.clock.now());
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
    async applyImport(uploadKey, expectedDiffHash, actorId, record) {
      tenant();
      const loaded = await load(uploadKey);
      if ('invalid' in loaded) return loaded;
      const runId = newId(deps.clock);
      const startedAt = deps.clock.now();
      const extrasIds = new ExtrasIds(() => newId(deps.clock));
      // The test file keys this apply stored, deleted again if the transaction rolls back.
      const stored: string[] = [];
      let applied: number;
      try {
        if (loaded.extras.length > 0) {
          // WP-537, REQ-BLOB-001: test files are stored before the transaction whose rows name
          // them, and only for a bundle the preview's hash still describes, so a refused or
          // stale import stores none. The transaction plans again with the same ids and keys.
          const before = await withTenant(db, tenant(), (tx) => diffIn(tx, loaded, extrasIds));
          if (before.diffHash !== expectedDiffHash) return { stale: true };
          await storeTestFiles(blobs, tenant(), before.plan, stored);
        }
        const outcome = await withTenant<{ stale: true } | { applied: number }>(
          db,
          tenant(),
          async (tx) => {
            await bundles.lockImport(tx, tenant());
            const diff = await diffIn(tx, loaded, extrasIds);
            const { changes, diffHash } = diff;
            if (diffHash !== expectedDiffHash) return { stale: true as const };
            const written = await applyIn(tx, diff, startedAt, actorId);
            for (const { change, entityId, table } of written) {
              // REQ-CON-008: a mapping is audited without its source and scripts (WP-538).
              const image =
                bundleTypeOf(change.entityType) === 'mappings' ? mappingAuditImage : same;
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
          if (stored.length === 0) return outcome;
          const undeleted = await deleteTestFiles(blobs, stored, deps.logger);
          return { ...outcome, rolledBack: rolledBackNote(stored.length, undeleted.length) };
        }
        applied = outcome.applied;
      } catch (error) {
        // Backlog #314 review: nothing names the stored test files once the transaction rolled
        // back, so they are deleted, as far as the store allows.
        const undeleted = await deleteTestFiles(blobs, stored, deps.logger);
        const invalid = asInvalid(error);
        if (invalid !== null) {
          if (stored.length === 0) return invalid;
          const note = rolledBackNote(stored.length, undeleted.length);
          return { ...invalid, invalid: `${invalid.invalid}; ${note}` };
        }
        throw error;
      }
      // WP-502 rule: one snapshot per mutation, after it commits.
      // SPEC-Q-217 (point 6): one snapshot per mutation, after it commits (the WP-502 rule). A
      // publish that fails still records the run, as `error`, so the summary audit event names a
      // run that exists; previewing (now empty) and applying again publishes.
      let published = true;
      try {
        await importer.publish(tenant());
      } catch {
        published = false;
      }
      const run = await completedRun(runId, startedAt, applied, published ? 'ok' : 'error');
      return { run, published };
    },
  };
  return source;

  /** Reads and checks the staged bundle; never trusts its content (REQ-SEC-003). */
  async function load(uploadKey: string): Promise<LoadedBundle | ImportInvalid> {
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
      // script. Preview and apply both pass here, outside any transaction.
      const recompiled = await recompileBundleMappings(parsed);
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
    const target = await bundles.readConfig(tx, tenant(), ALL);
    if (!target.ok) throw new Error('readConfig of the whole tenant reported missing ids');
    // SPEC-Q-660: a version the target holds with the same source is compared as stored.
    const entities = withStoredVersions(loaded.entities, target.entities);
    const entityChanges = configDiff(entities, target.entities, loaded.manifest.scope);
    // Q-587: checked with the diff, so preview and apply refuse the bundle whatever hash the
    // apply names, and before any test file is stored.
    const unfit = bundleChannelSettingsFault(deps.registry, entityChanges);
    if (unfit !== undefined) throw unfit;
    const plan =
      loaded.extras.length === 0
        ? EMPTY_PLAN
        : await planMappingExtras(tx, {
            tenantId: tenant(),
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
    };
    const written = await importer.apply(tx, tenant(), ids, imports, options);
    const extras =
      plan.changes.length === 0 ? [] : await applyMappingExtras(tx, tenant(), ids, plan, options);
    const compiled = compiledRules(await importer.compile(tx, tenant()));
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

  /** The import's run, created and completed at once (Q-076 point 3). */
  async function completedRun(
    runId: string,
    startedAt: Date,
    applied: number,
    status: 'ok' | 'error',
  ): Promise<RunRec> {
    await deps.tracking.createRun(tenant(), {
      id: runId,
      trigger: 'manual',
      startedAt: startedAt.toISOString(),
    });
    await deps.tracking.addRunCounts(tenant(), runId, 0, { ok: applied });
    const run = await deps.tracking.completeRun(tenant(), runId, {
      status,
      endedAt: deps.clock.now().toISOString(),
    });
    return {
      id: run.id,
      trigger: run.trigger,
      status: run.status,
      routeId: null,
      startedAt: run.startedAt,
      endedAt: run.endedAt ?? null,
      counts: { pending: 0, ok: applied, error: 0 },
    };
  }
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
