import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import { createMemoryTrackingStore, MemoryBlobStore } from '@spur/adapters-local';
import type { BundleEntities, BundlesRepository, Database, ImportChange } from '@spur/db';
import { type BundleContent, buildBundleArchive, SpurError } from '@spur/domain';
import type { AuditEntry } from '@spur/graphql';
import { describe, expect, it } from 'vitest';
import { type ConfigImporter, databaseBundlesSource } from '../src/sources/bundles.ts';
import { clock, T, U } from './fakes.ts';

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

function setup(target: BundleEntities = empty()) {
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
    },
    readConfig: async () => ({
      ok: true as const,
      tenantSlug: 'acme',
      entities: (calls.order.push('read'), target),
      ids: Object.fromEntries(Object.keys(empty()).map((k) => [k, new Map()])),
    }),
  } as unknown as BundlesRepository;
  const source = databaseBundlesSource(
    { db, bundles, blobs, clock, tracking, sourceEnv: 'test', snapshots: {} as never, importer },
    T.acme,
  );
  const audits: AuditEntry[] = [];
  const record = async (entry: AuditEntry) => {
    audits.push(entry);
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
  return { source, tracking, calls, audits, record, stage, failApply, failPublish };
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
    // The import lock is taken before the diff is recomputed and checked.
    expect(s.calls.order).toEqual(['lock', 'read']);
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
    expect(result).toMatchObject({
      published: false,
      run: { status: 'error', counts: { ok: 1, error: 0 } },
    });
    expect(await s.tracking.getRun(T.acme, result.run.id)).toMatchObject({ status: 'error' });
    const summary = s.audits.find((a) => a.entityType === 'run');
    expect(summary?.entityId).toBe(result.run.id);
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
    expect(await s.source.applyImport(key, diff.diffHash, U.ada, s.record)).toEqual({
      invalid: 'partners RETAILCO: Invalid value',
    });
    expect(s.calls.publish).toBe(0);
    expect(await s.source.applyImport(`${key}x`, 'h', U.ada, s.record)).toEqual({
      invalid: 'Nothing was uploaded at this key',
    });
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
