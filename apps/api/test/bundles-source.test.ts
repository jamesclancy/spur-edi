import { createHash, randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import { createMemoryTrackingStore, MemoryBlobStore } from '@spur/adapters-local';
import {
  type BundleEntities,
  type BundlesRepository,
  type Database,
  type ImportChange,
  parseBundleEntities,
  splitMappingExtras,
} from '@spur/db';
import { type BundleContent, buildBundleArchive, readBundleArchive, SpurError } from '@spur/domain';
import { type AuditRow, configDiff, diffHashOf } from '@spur/graphql';
import { sourceHash } from '@spur/script-runtime';
import { describe, expect, it } from 'vitest';
import { inlineImportRunner } from '../src/sources/bundle-import-runner.ts';
import { deleteTestFiles } from '../src/sources/bundle-mapping-extras.ts';
import { recompileBundleMappings } from '../src/sources/bundle-recompile.ts';
import {
  type BundlesDeps,
  type ConfigImporter,
  databaseBundlesSource,
  executeImport,
  FAILED_IMPORT_REASON,
  rolledBackNote,
  STALE_IMPORT_REASON,
  UNPUBLISHED_IMPORT_REASON,
} from '../src/sources/bundles.ts';
import { compileMappingSource, TEST_FILE_MAX_BYTES } from '../src/sources/mappings.ts';
import { captureLogger, clock, T, U } from './fakes.ts';

// Unit tests of the WP-522 import paths of the Postgres bundles source over in-memory stores and
// a stand-in importer; bundles.int.test.ts runs the same paths against Postgres.

/** A Database whose transactions, nested ones too, run the callback with one marker tx. */
const TX: Record<string, unknown> = { execute: async () => ({ rows: [] }) };
TX.transaction = async (fn: (tx: unknown) => unknown) => fn(TX);
const db = { transaction: async (fn: (tx: unknown) => unknown) => fn(TX) } as unknown as Database;

const empty = (): BundleEntities => ({
  partners: [],
  partnerGroups: [],
  envelopeProfiles: [],
  channels: [],
  routes: [],
  rules: [],
  grammars: [],
  mappings: [],
  codeLists: [],
});
const PARTNER = {
  code: 'RETAILCO',
  name: 'Retail Co',
  isSelf: false,
  active: true,
  ackSlaMinutes: 60,
  attributes: {},
  identifiers: [],
};
const CHANNEL = {
  code: 'AS2-IN',
  name: 'AS2 in',
  direction: 'in',
  type: 'as2',
  settings: { url: 'https://example.invalid' },
  scheduleCron: null,
  timezone: 'UTC',
  filenameTemplate: null,
  archive: false,
  active: true,
};

function setup(target: BundleEntities = empty(), options: { onLock?: () => void } = {}) {
  const blobs = new MemoryBlobStore({ clock });
  const tracking = createMemoryTrackingStore({ clock });
  const calls = { apply: [] as ImportChange[][], compile: 0, publish: 0, order: [] as string[] };
  let applyError: unknown = null;
  let publishError: unknown = null;
  const importer: ConfigImporter = {
    apply: async (_tx, _tenant, _ids, changes) => {
      calls.apply.push([...changes]);
      if (applyError !== null) throw applyError;
      return changes.map((c, i) => ({ ...c, table: c.type, entityId: `id-${i}` }));
    },
    compile: async () => {
      calls.compile += 1;
    },
    publish: async () => {
      calls.publish += 1;
      if (publishError !== null) throw publishError;
    },
  };
  const bundles = {
    lockImport: async () => {
      calls.order.push('lock');
      options.onLock?.();
    },
    readConfig: async () => ({
      ok: true as const,
      tenantSlug: 'acme',
      entities: (calls.order.push('read'), target),
      ids: Object.fromEntries(Object.keys(empty()).map((k) => [k, new Map()])),
    }),
  } as unknown as BundlesRepository;
  // WP-720: the asynchronous import audits through the writer; the request's `record` is unused.
  const audits: AuditRow[] = [];
  const deps: BundlesDeps = {
    db,
    bundles,
    blobs,
    clock,
    tracking,
    sourceEnv: 'test',
    snapshots: {} as never,
    importer,
    audit: {
      write: async (row) => {
        audits.push(row);
      },
    },
  };
  // Waits for the import, so each test reads the ended run in the answer.
  const runner = inlineImportRunner((job) => executeImport(deps, job), { wait: true });
  const source = databaseBundlesSource({ ...deps, runner }, T.acme);
  const sourceWith = (over: Partial<BundlesDeps>) =>
    databaseBundlesSource({ ...deps, runner, ...over }, T.acme);
  const record = async () => {
    throw new Error('the asynchronous import never audits through the request');
  };
  const stage = async (bytes: Uint8Array) => {
    const id = randomUUID();
    const key = `t/${T.acme}/uploads/config_bundle/${id}`;
    await blobs.put(key, bytes, { tenantId: T.acme, artifactId: id, contentType: 'x' });
    return key;
  };
  const failApply = (error: unknown) => {
    applyError = error;
  };
  const failPublish = (error: unknown) => {
    publishError = error;
  };
  return {
    source,
    sourceWith,
    deps,
    tracking,
    calls,
    audits,
    record,
    stage,
    failApply,
    failPublish,
  };
}

const archive = (content: Partial<BundleContent>) =>
  buildBundleArchive(
    { ...empty(), ...content },
    {
      bundleId: randomUUID(),
      sourceTenant: 'acme',
      sourceEnv: 'test',
      exportedAt: '2026-12-22T00:00:00.000Z',
      scope: 'all',
    },
  ).bytes;

describe('WP-522 bundles source: preview', () => {
  it('AC2 previews creates, trial-applies and compiles, and publishes nothing', async () => {
    const s = setup();
    const key = await s.stage(archive({ partners: [PARTNER], channels: [CHANNEL] }));
    const diff = await s.source.previewImport(key);
    if ('invalid' in diff) throw new Error(diff.invalid);
    expect(diff.changes.map((c) => `${c.action} ${c.entityType} ${c.code}`)).toEqual([
      'create partner RETAILCO',
      'create channel AS2-IN',
    ]);
    expect(diff.diffHash).toMatch(/^[0-9a-f]{64}$/);
    expect(s.calls).toMatchObject({ compile: 1, publish: 0 });
    expect(s.calls.apply[0]?.map((c) => c.type)).toEqual(['partners', 'channels']);
  });

  it.each([
    ['nothing was uploaded', null, 'Nothing was uploaded at this key'],
    ['the upload is not a zip', new Uint8Array([1, 2]), 'The upload is not a zip archive'],
    [
      'an entity has a field outside the format',
      archive({ channels: [{ ...CHANNEL, secretRef: 'arn:x' }] }),
      'Invalid channels entry in the bundle',
    ],
  ])('Q-076 a preview where %s is invalid', async (_, bytes, message) => {
    const s = setup();
    const key =
      bytes === null ? `t/${T.acme}/uploads/config_bundle/${randomUUID()}` : await s.stage(bytes);
    expect(await s.source.previewImport(key)).toEqual({
      invalid: expect.stringContaining(message),
    });
    expect(s.calls.compile).toBe(0);
  });

  it('Q-076 a write the trial apply refuses makes the preview invalid', async () => {
    const s = setup();
    s.failApply(new SpurError('CONFIG_INVALID', 'routes R names channel C'));
    const key = await s.stage(archive({ partners: [PARTNER] }));
    expect(await s.source.previewImport(key)).toEqual({ invalid: 'routes R names channel C' });
  });

  it('REQ-API-004 an unexpected failure is not reported as an invalid bundle', async () => {
    const s = setup();
    s.failApply(new Error('connection lost'));
    const key = await s.stage(archive({ partners: [PARTNER] }));
    await expect(s.source.previewImport(key)).rejects.toThrow('connection lost');
  });
});

describe('WP-522 bundles source: apply', () => {
  it('AC4 applies, audits each change and the import, publishes once and completes a run', async () => {
    const s = setup();
    const key = await s.stage(archive({ partners: [PARTNER], channels: [CHANNEL] }));
    const diff = await s.source.previewImport(key);
    if ('invalid' in diff) throw new Error(diff.invalid);
    s.calls.order.length = 0;
    const result = await s.source.applyImport(key, diff.diffHash, U.ada, s.record);
    if (!('run' in result)) throw new Error('expected a run');
    // WP-720: the request diffs once to check the hash; the import takes the lock before the
    // diff is recomputed and checked again.
    expect(s.calls.order).toEqual(['read', 'lock', 'read']);
    expect(result.published).toBe(true);
    expect(result.run).toMatchObject({
      trigger: 'manual',
      status: 'ok',
      routeId: null,
      counts: { pending: 0, ok: 2, error: 0 },
    });
    expect(await s.tracking.getRun(T.acme, result.run.id)).toMatchObject({ status: 'ok' });
    expect(s.calls.publish).toBe(1);
    expect(s.audits.map((a) => `${a.action} ${a.entityType}`)).toEqual([
      'applyConfigImport partners',
      'applyConfigImport channels',
      'applyConfigImport run',
    ]);
    expect(s.audits[2]).toMatchObject({
      entityId: result.run.id,
      actorId: U.ada,
      after: { uploadKey: key, diffHash: diff.diffHash, changes: { create: 2 } },
    });
    expect(s.audits[0]?.after).toEqual(PARTNER);
  });

  it('AC4 SPEC-Q-217 a failed publish still records the run, as error, for the audited import', async () => {
    const s = setup();
    const key = await s.stage(archive({ partners: [PARTNER] }));
    const diff = await s.source.previewImport(key);
    if ('invalid' in diff) throw new Error(diff.invalid);
    s.failPublish(new Error('snapshot store down'));
    const result = await s.source.applyImport(key, diff.diffHash, U.ada, s.record);
    if (!('run' in result)) throw new Error('expected a run');
    // WP-720: the publish failure ends the run `error`; the reason is audited on the run.
    expect(result).toMatchObject({ run: { status: 'error', counts: { ok: 1, error: 0 } } });
    expect(await s.tracking.getRun(T.acme, result.run.id)).toMatchObject({ status: 'error' });
    const [summary, failure] = s.audits.filter((a) => a.entityType === 'run');
    expect(summary?.entityId).toBe(result.run.id);
    expect(failure).toMatchObject({
      entityId: result.run.id,
      after: { status: 'error', reason: UNPUBLISHED_IMPORT_REASON },
    });
  });

  it('REQ-SEC-003 SPEC-Q-217 a staged object over 64 MiB is refused while it streams', async () => {
    const s = setup();
    const chunk = new Uint8Array(1024 * 1024);
    let served = 0;
    const blobs = {
      get: async () =>
        Readable.from(
          (function* () {
            for (let i = 0; i < 1000; i++) {
              served += 1;
              yield chunk;
            }
          })(),
        ),
    } as unknown as MemoryBlobStore;
    const source = databaseBundlesSource(
      {
        db,
        bundles: {} as BundlesRepository,
        blobs,
        clock,
        tracking: s.tracking,
        sourceEnv: 'test',
        snapshots: {} as never,
      },
      T.acme,
    );
    const key = `t/${T.acme}/uploads/config_bundle/${randomUUID()}`;
    expect(await source.previewImport(key)).toEqual({ invalid: 'The bundle is too large' });
    expect(served).toBeLessThanOrEqual(66);
  });

  it('AC3 a stale hash applies, audits and publishes nothing', async () => {
    const s = setup();
    const key = await s.stage(archive({ partners: [PARTNER] }));
    expect(await s.source.applyImport(key, 'stale', U.ada, s.record)).toEqual({ stale: true });
    expect(s.calls).toMatchObject({ apply: [], publish: 0 });
    expect(s.audits).toEqual([]);
  });

  it('Q-076 a refused write is invalid and publishes nothing', async () => {
    const s = setup();
    const key = await s.stage(archive({ partners: [PARTNER] }));
    const diff = await s.source.previewImport(key);
    if ('invalid' in diff) throw new Error(diff.invalid);
    s.failApply(new SpurError('CONFIG_INVALID', 'partners RETAILCO: Invalid value'));
    // WP-720: the refusal comes from the import, after the answer: the run ends `error`.
    const result = await s.source.applyImport(key, diff.diffHash, U.ada, s.record);
    if (!('run' in result)) throw new Error('expected a run');
    expect(result.run).toMatchObject({ status: 'error', counts: { ok: 0 } });
    expect(s.audits).toEqual([
      expect.objectContaining({
        entityType: 'run',
        entityId: result.run.id,
        after: expect.objectContaining({ reason: 'partners RETAILCO: Invalid value' }),
      }),
    ]);
    expect(s.calls.publish).toBe(0);
    expect(await s.source.applyImport(`${key}x`, 'h', U.ada, s.record)).toEqual({
      invalid: 'Nothing was uploaded at this key',
    });
  });

  it('WP-720 REQ-API-004 an unexpected failure in the import ends the run error with a generic reason', async () => {
    const s = setup();
    const key = await s.stage(archive({ partners: [PARTNER] }));
    const diff = await s.source.previewImport(key);
    if ('invalid' in diff) throw new Error(diff.invalid);
    s.failApply(new Error('connection reset with a secret detail'));
    const result = await s.source.applyImport(key, diff.diffHash, U.ada, s.record);
    if (!('run' in result)) throw new Error('expected a run');
    expect(result.run.status).toBe('error');
    expect(s.audits).toEqual([
      expect.objectContaining({ after: expect.objectContaining({ reason: FAILED_IMPORT_REASON }) }),
    ]);
    expect(JSON.stringify(s.audits)).not.toContain('secret detail');
  });

  it('WP-720 AC3 the same upload and hash applied twice imports once and answers the first run', async () => {
    const s = setup();
    const key = await s.stage(archive({ partners: [PARTNER] }));
    const diff = await s.source.previewImport(key);
    if ('invalid' in diff) throw new Error(diff.invalid);
    const first = await s.source.applyImport(key, diff.diffHash, U.ada, s.record);
    const second = await s.source.applyImport(key, diff.diffHash, U.ada, s.record);
    if (!('run' in first) || !('run' in second)) throw new Error('expected runs');
    expect(second.run).toEqual(first.run);
    expect(s.calls.publish).toBe(1);
    expect(s.audits.filter((a) => a.entityType === 'run')).toHaveLength(1);
  });

  it('WP-720 a change between the answer and the import lock ends the run error as stale', async () => {
    const target = empty();
    const s = setup(target, {
      // Another import commits a partner after the apply answered.
      onLock: () => {
        target.partners = [{ ...PARTNER, code: 'OTHER' }];
      },
    });
    const key = await s.stage(archive({ partners: [PARTNER] }));
    const diff = await s.source.previewImport(key);
    if ('invalid' in diff) throw new Error(diff.invalid);
    const result = await s.source.applyImport(key, diff.diffHash, U.ada, s.record);
    if (!('run' in result)) throw new Error('expected a run');
    expect(result.run.status).toBe('error');
    expect(s.audits.map((a) => a.after?.reason)).toEqual([STALE_IMPORT_REASON]);
    expect(s.calls).toMatchObject({ publish: 0 });
  });

  it('WP-720 an import job whose run has ended does nothing', async () => {
    const s = setup();
    const key = await s.stage(archive({ partners: [PARTNER] }));
    const diff = await s.source.previewImport(key);
    if ('invalid' in diff) throw new Error(diff.invalid);
    const result = await s.source.applyImport(key, diff.diffHash, U.ada, s.record);
    if (!('run' in result)) throw new Error('expected a run');
    const job = {
      tenantId: T.acme,
      runId: result.run.id,
      uploadKey: key,
      expectedDiffHash: diff.diffHash,
      actorId: U.ada,
    };
    await executeImport(s.deps, job);
    await executeImport(s.deps, { ...job, runId: randomUUID() });
    expect(s.calls.publish).toBe(1);
  });

  it('WP-720 a run whose import cannot start ends error and the failure is logged by code', async () => {
    const s = setup();
    const logger = captureLogger();
    const source = s.sourceWith({
      logger,
      runner: {
        start: async () => {
          throw Object.assign(new Error('throttled with detail'), { code: 'TooManyRequests' });
        },
      },
    });
    const key = await s.stage(archive({ partners: [PARTNER] }));
    const diff = await source.previewImport(key);
    if ('invalid' in diff) throw new Error(diff.invalid);
    const result = await source.applyImport(key, diff.diffHash, U.ada, s.record);
    if (!('run' in result)) throw new Error('expected a run');
    expect(result.run.status).toBe('error');
    expect(JSON.stringify(logger.lines)).toContain('TooManyRequests');
    expect(JSON.stringify(logger.lines)).not.toContain('detail');
  });

  it('WP-720 an audit write that fails is logged and the run still ends', async () => {
    const s = setup();
    const logger = captureLogger();
    const deps: BundlesDeps = {
      ...s.deps,
      logger,
      audit: {
        write: async () => {
          throw Object.assign(new Error('audit down'), { code: 'ECONNRESET' });
        },
      },
    };
    const source = databaseBundlesSource(
      { ...deps, runner: inlineImportRunner((job) => executeImport(deps, job), { wait: true }) },
      T.acme,
    );
    const key = await s.stage(archive({ partners: [PARTNER] }));
    const diff = await source.previewImport(key);
    if ('invalid' in diff) throw new Error(diff.invalid);
    const result = await source.applyImport(key, diff.diffHash, U.ada, s.record);
    if (!('run' in result)) throw new Error('expected a run');
    // The summary audit fails inside the transaction, so the import fails; its failure audit
    // fails as well and is logged by code.
    expect(result.run.status).toBe('error');
    expect(JSON.stringify(logger.lines)).toContain('bundle_import.audit_failed');
  });

  it('WP-720 with no audit writer the import still runs and ends its run', async () => {
    const s = setup();
    const { audit: _audit, ...deps } = s.deps;
    const source = databaseBundlesSource(
      { ...deps, runner: inlineImportRunner((job) => executeImport(deps, job), { wait: true }) },
      T.acme,
    );
    const key = await s.stage(archive({ partners: [PARTNER] }));
    const diff = await source.previewImport(key);
    if ('invalid' in diff) throw new Error(diff.invalid);
    const result = await source.applyImport(key, diff.diffHash, U.ada, s.record);
    if (!('run' in result)) throw new Error('expected a run');
    expect(result.run.status).toBe('ok');
  });

  it('Q-070 without a tenant import is FORBIDDEN', async () => {
    const s = setup();
    const key = await s.stage(archive({}));
    const source = databaseBundlesSource(
      {
        db,
        bundles: {} as BundlesRepository,
        blobs: new MemoryBlobStore({ clock }),
        clock,
        tracking: s.tracking,
        sourceEnv: 'test',
        snapshots: {} as never,
      },
      null,
    );
    await expect(source.previewImport(key)).rejects.toThrow('Choose a tenant first');
  });
});

// WP-538: the import compiles every mapping version from its source before the diff, so the
// preview, the hash and the writes carry the fresh compile, never the bundle's script.
const MAPPING_SOURCE = `import { defineMapping } from '@spur/mapping-sdk';
export default defineMapping((input) => input);
`;
const mappingWith = (fields: Record<string, unknown>, source = MAPPING_SOURCE) => ({
  code: 'M1',
  name: 'M',
  fromEditype: 'json',
  fromMessageType: 'in',
  toEditype: 'json',
  toMessageType: 'out',
  currentVersion: 1,
  versions: [
    {
      version: 1,
      source,
      compiledJs: 'globalThis.TAMPERED = 1;',
      sourceMap: null,
      sdkVersion: '9.9.9',
      sourceHash: sourceHash(source),
      notes: null,
      ...fields,
    },
  ],
});
const mappingArchive = (fields: Record<string, unknown> = {}, source?: string) =>
  archive({ mappings: [mappingWith(fields, source)] } as unknown as Partial<BundleContent>);

describe('WP-538 bundles source: mapping scripts are recompiled', () => {
  it('Q-655 REQ-SEC-003 the preview and the writes carry the fresh compile, never the bundle script', async () => {
    const compiled = await compileMappingSource(MAPPING_SOURCE);
    if (!compiled.ok) throw new Error('the test source does not compile');
    const s = setup();
    const key = await s.stage(mappingArchive());
    const diff = await s.source.previewImport(key);
    if ('invalid' in diff) throw new Error(diff.invalid);
    const expected = {
      compiledJs: compiled.compiledJs,
      sourceMap: compiled.sourceMap,
      sdkVersion: compiled.sdkVersion,
      sourceHash: compiled.sourceHash,
    };
    // Q-749: the preview lists the version by its source digest; the writes carry the compile.
    expect(diff.changes[0]?.after).toMatchObject({
      versions: [{ sdkVersion: compiled.sdkVersion, sourceHash: compiled.sourceHash }],
    });
    expect(JSON.stringify(diff.changes)).not.toContain('TAMPERED');
    const result = await s.source.applyImport(key, diff.diffHash, U.ada, s.record);
    expect('run' in result).toBe(true);
    expect(s.calls.apply.at(-1)?.[0]?.after).toMatchObject({ versions: [expected] });
    expect(JSON.stringify(s.calls.apply)).not.toContain('TAMPERED');
    expect(JSON.stringify(s.audits)).not.toContain('TAMPERED');
  });

  it('Q-655 AC6 REQ-API-009 bundles differing only in compiled fields give the same changes and hash', async () => {
    const s = setup();
    const a = await s.source.previewImport(await s.stage(mappingArchive()));
    const b = await s.source.previewImport(
      await s.stage(mappingArchive({ compiledJs: null, sourceMap: 'x', sdkVersion: '0.0.1' })),
    );
    const c = await s.source.previewImport(
      await s.stage(mappingArchive({}, `${MAPPING_SOURCE}// changed\n`)),
    );
    if ('invalid' in a || 'invalid' in b || 'invalid' in c) throw new Error('expected diffs');
    expect(b).toEqual(a);
    expect(c.diffHash).not.toBe(a.diffHash);
  });

  it('WP-721 AC3 Q-921 ConfigDiff has no warning field: a differing script adds no note to the preview', async () => {
    const s = setup();
    const diff = await s.source.previewImport(await s.stage(mappingArchive()));
    if ('invalid' in diff) throw new Error(diff.invalid);
    // The note is left out (deliverable 3): only the frozen ConfigDiff fields, and the change of
    // the mapping lists its version by digest without any remark about the bundle's script.
    expect(Object.keys(diff).sort()).toEqual(['changes', 'diffHash']);
    expect(diff.changes).toHaveLength(1);
    expect(Object.keys(diff.changes[0] ?? {}).sort()).toEqual(
      ['action', 'after', 'before', 'code', 'entityType'].sort(),
    );
  });

  it('Q-656 AC3 a version that does not compile is invalid at preview and apply; nothing is written', async () => {
    const s = setup();
    const key = await s.stage(mappingArchive({}, 'export default {'));
    const invalid = {
      invalid: expect.stringMatching(
        /^mappings M1 version 1 does not compile at line 1 column \d+$/,
      ),
    };
    // WP-720 deliverable 4: the preview no longer compiles; the import's run reports the fault.
    const diff = await s.source.previewImport(key);
    if ('invalid' in diff) throw new Error(diff.invalid);
    s.calls.apply.length = 0;
    s.calls.compile = 0;
    const result = await s.source.applyImport(key, diff.diffHash, U.ada, s.record);
    if (!('run' in result)) throw new Error('expected a run');
    expect(result.run.status).toBe('error');
    expect(s.calls).toMatchObject({ apply: [], compile: 0, publish: 0 });
    expect(s.audits).toEqual([
      expect.objectContaining({
        entityId: result.run.id,
        after: expect.objectContaining({ reason: invalid.invalid }),
      }),
    ]);
  });
});

// WP-719 (Q-749): previews and import audits list mapping versions by source digest and length.
describe('WP-719 bundles source: mapping source digests', () => {
  const digest = {
    sourceSha256: createHash('sha256').update(MAPPING_SOURCE, 'utf8').digest('hex'),
    sourceBytes: Buffer.byteLength(MAPPING_SOURCE, 'utf8'),
  };

  it('WP-719 AC4 REQ-API-008 the preview and the import audit show the digest and length, never the source', async () => {
    const s = setup();
    const key = await s.stage(mappingArchive());
    const diff = await s.source.previewImport(key);
    if ('invalid' in diff) throw new Error(diff.invalid);
    const after = diff.changes[0]?.after as { versions: Record<string, unknown>[] } | undefined;
    const version = after?.versions[0];
    expect(version).toMatchObject({ version: 1, compiled: true, ...digest });
    for (const field of ['source', 'compiledJs', 'sourceMap']) {
      expect(version).not.toHaveProperty(field);
    }
    expect(JSON.stringify(diff)).not.toContain('defineMapping');
    expect(diff.diffHash).toBe(diffHashOf(diff.changes));
    const result = await s.source.applyImport(key, diff.diffHash, U.ada, s.record);
    expect('run' in result).toBe(true);
    // The writes still carry the source; the audit entries do not.
    expect(JSON.stringify(s.calls.apply)).toContain('defineMapping');
    expect(s.audits[0]?.after).toMatchObject({ versions: [{ version: 1, ...digest }] });
    expect(JSON.stringify(s.audits)).not.toContain('defineMapping');
  });

  it('WP-719 AC5 Q-749 point 2 a preview hashed over the source before this change is stale', async () => {
    const s = setup();
    const bytes = mappingArchive();
    const key = await s.stage(bytes);
    const diff = await s.source.previewImport(key);
    if ('invalid' in diff) throw new Error(diff.invalid);
    // The hash a preview made before WP-719 gave: over the changes with the versions' source.
    const read = readBundleArchive(bytes);
    if (!read.ok) throw new Error(read.message);
    const entities = await recompileBundleMappings(
      parseBundleEntities(read.content, { testFileMaxBytes: TEST_FILE_MAX_BYTES }),
    );
    const oldHash = diffHashOf(configDiff(splitMappingExtras(entities).core, empty(), 'all'));
    expect(oldHash).not.toBe(diff.diffHash);
    s.calls.apply.length = 0;
    // The resolver answers `stale` with the existing CONFLICT UserError on expectedDiffHash.
    expect(await s.source.applyImport(key, oldHash, U.ada, s.record)).toEqual({ stale: true });
    expect(s.calls).toMatchObject({ apply: [], publish: 0 });
    expect(s.audits).toEqual([]);
  });
});

describe('WP-719 backlog #314 review test files of a rolled-back import', () => {
  it('WP-719 AC2 deleteTestFiles tries every key and logs a failure with its key and code only', async () => {
    const logger = captureLogger();
    const deleted: string[] = [];
    const blobs = {
      delete: async (key: string) => {
        if (key === 'k2') throw new SpurError('INTERNAL', 'store down');
        deleted.push(key);
      },
    };
    expect(await deleteTestFiles(blobs, ['k1', 'k2', 'k3'], logger)).toEqual(['k2']);
    expect(deleted).toEqual(['k1', 'k3']);
    expect(logger.lines).toEqual([
      {
        message: 'bundle import test file not deleted after rollback',
        data: { key: 'k2', code: 'INTERNAL' },
      },
    ]);
  });

  it('WP-719 AC2 the run error says the import was rolled back and what became of its files', () => {
    expect(rolledBackNote(4, 0)).toBe(
      'the import was rolled back and the 4 test files it stored were deleted',
    );
    expect(rolledBackNote(4, 1)).toBe(
      'the import was rolled back; 1 of the 4 test files it stored could not be deleted',
    );
    expect(rolledBackNote(0, 0)).toBe('the import was rolled back');
  });
});
