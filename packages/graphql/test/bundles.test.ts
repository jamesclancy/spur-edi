import { createHash } from 'node:crypto';
import type { Role } from '@spur/domain';
import { unzipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import {
  BUNDLE_FILES,
  type BundleContent,
  buildBundleArchive,
  bundleKey,
  canonicalJson,
} from '../src/bundles.ts';
import { createMockWorld, FIXTURE_IDS as I } from '../src/mocks/fixtures.ts';
import type { World } from '../src/records.ts';
import { createStubContext, fixedClock, STUB_PRINCIPAL } from '../src/stub-context.ts';
import { run } from './helpers.ts';

// WP-522 bundle serialization and the bundle resolvers over the mock sources; the Postgres
// source is covered by apps/api/test/bundles.int.test.ts.

const [acme, globex] = I.tenant as unknown as [string, string];
const BUNDLE_A = '01940000-0000-7000-8000-00000000b001';
const BUNDLE_B = '01940000-0000-7000-8000-00000000b002';
const FIXED = '2026-12-22T10:00:00.000Z';

const content = (): BundleContent => ({
  partners: [
    { code: 'BIGBOX', name: 'Big Box', attributes: { z: 1, a: { y: 2, b: 3 } } },
    { code: 'RETAILCO', name: 'Retail Co' },
  ],
  partnerGroups: [],
  envelopeProfiles: [],
  channels: [{ code: 'AS2-IN', settings: { url: 'https://example.invalid' } }],
  routes: [],
  rules: [],
  grammars: [],
  mappings: [],
  codeLists: [],
});
const meta = (bundleId: string, exportedAt: string) => ({
  bundleId,
  sourceTenant: 'acme',
  sourceEnv: 'local',
  exportedAt,
  scope: 'all' as const,
});

describe('WP-522 bundle serialization', () => {
  it('REQ-SEC-003 canonicalJson sorts object keys at every level and keeps array order', () => {
    expect(canonicalJson({ b: [{ d: 1, c: 2 }], a: null, u: undefined })).toBe(
      '{\n  "a": null,\n  "b": [\n    {\n      "c": 2,\n      "d": 1\n    }\n  ]\n}\n',
    );
    expect(canonicalJson({ x: 1, y: 2 })).toBe(canonicalJson({ y: 2, x: 1 }));
  });

  it('AC1 two archives of the same content differ only in the manifest id and time', () => {
    const a = buildBundleArchive(content(), meta(BUNDLE_A, '2026-12-22T10:00:00.000Z'));
    const b = buildBundleArchive(content(), meta(BUNDLE_B, '2026-12-22T11:00:00.000Z'));
    const fa = unzipSync(a.bytes);
    const fb = unzipSync(b.bytes);
    expect(Object.keys(fa)).toEqual([...Object.values(BUNDLE_FILES), 'manifest.json']);
    for (const name of Object.values(BUNDLE_FILES)) expect(fa[name]).toEqual(fb[name]);
    const { bundleId: _a, exportedAt: _ta, ...restA } = a.manifest;
    const { bundleId: _b, exportedAt: _tb, ...restB } = b.manifest;
    expect(restA).toEqual(restB);
    // Same meta, same bytes: the zip carries no clock-dependent field.
    const again = buildBundleArchive(content(), meta(BUNDLE_A, '2026-12-22T10:00:00.000Z'));
    expect(Buffer.from(again.bytes).equals(Buffer.from(a.bytes))).toBe(true);
  });

  it('Q-076 the manifest has format version, counts and the SHA-256 of each file', () => {
    const { bytes, manifest } = buildBundleArchive(content(), meta(BUNDLE_A, FIXED));
    const files = unzipSync(bytes);
    expect(manifest).toMatchObject({
      formatVersion: 1,
      sourceTenant: 'acme',
      scope: 'all',
      counts: { partners: 2, channels: 1, routes: 0 },
    });
    const partners = files['partners.json'] as Uint8Array;
    expect(manifest.files['partners.json']).toBe(
      createHash('sha256').update(partners).digest('hex'),
    );
    expect(JSON.parse(Buffer.from(files['manifest.json'] as Uint8Array).toString())).toEqual(
      manifest,
    );
  });

  it('REQ-BLOB-001 bundles live under t/<tenantId>/bundles/<bundleId>.zip', () => {
    expect(bundleKey(acme, BUNDLE_A)).toBe(`t/${acme}/bundles/${BUNDLE_A}.zip`);
  });
});

const as = (role: Role | null, world: World = createMockWorld(), tenantId = acme) =>
  createStubContext(world, fixedClock(), { ...STUB_PRINCIPAL, tenantId, role });

const EXPORT = `mutation ($scope: ConfigScopeInput!) {
  exportConfig(scope: $scope) {
    bundle { id version manifest sourceEnv createdBy { id } }
    errors { field code message }
  }
}`;

describe('WP-522 bundle resolvers over the mock sources', () => {
  it('REQ-API-008 exportConfig records the next version and audits it', async () => {
    const world = createMockWorld();
    const ctx = as('admin', world);
    const result = await run(EXPORT, { scope: { all: true } }, ctx);
    expect(result.errors).toBeUndefined();
    const bundle = result.data?.exportConfig.bundle;
    expect(bundle.version).toBe(2);
    expect(bundle.manifest).toMatchObject({ formatVersion: 1, scope: 'all', sourceTenant: 'acme' });
    const listed = await run('{ configBundles { id version } }', {}, ctx);
    expect(listed.data?.configBundles.map((b: { version: number }) => b.version)).toEqual([2, 1]);
    const audit = world.data[acme]?.auditEvents.find((e) => e.action === 'exportConfig');
    expect(audit).toMatchObject({ entityType: 'config_bundle', entityId: bundle.id });
  });

  it('REQ-SEC-008 every downloadUrl read is audited', async () => {
    const world = createMockWorld();
    const ctx = as('admin', world);
    const result = await run('{ configBundles { id downloadUrl } }', {}, ctx);
    const [bundle] = result.data?.configBundles ?? [];
    expect(bundle.downloadUrl).toContain(`/t/${acme}/bundles/${bundle.id}.zip`);
    const audits = world.data[acme]?.auditEvents.filter((e) => e.action === 'downloadConfigBundle');
    expect(audits?.map((e) => e.entityId)).toEqual([bundle.id]);
  });

  it('REQ-API-004 exportConfig rejects an empty scope and ids that are not UUIDs', async () => {
    const ctx = as('admin');
    const empty = await run(EXPORT, { scope: { all: false, partnerIds: [] } }, ctx);
    expect(empty.data?.exportConfig.errors).toEqual([
      { field: ['scope'], code: 'CONFIG_INVALID', message: 'Choose all or at least one entity' },
    ]);
    const bad = await run(EXPORT, { scope: { channelIds: ['nope'] } }, ctx);
    expect(bad.data?.exportConfig.errors[0]).toMatchObject({
      field: ['scope', 'channelIds', '0'],
      code: 'CONFIG_INVALID',
    });
  });

  it('REQ-SEC-001 exportConfig with an id of another tenant is NOT_FOUND and records nothing', async () => {
    const world = createMockWorld();
    const otherPartner = world.data[globex]?.partners[0]?.id as string;
    const ctx = as('admin', world);
    const result = await run(EXPORT, { scope: { partnerIds: [otherPartner] } }, ctx);
    expect(result.data?.exportConfig).toEqual({
      bundle: null,
      errors: [
        {
          field: ['scope', 'partnerIds'],
          code: 'NOT_FOUND',
          message: `Not found: ${otherPartner}`,
        },
      ],
    });
    expect(world.data[acme]?.configBundles).toHaveLength(1);
  });

  it.each<Role>(['developer', 'operator', 'viewer'])(
    'section 15 a %s gets FORBIDDEN for every bundle operation',
    async (role) => {
      const ctx = as(role);
      for (const op of [
        '{ configBundles { id } }',
        'mutation { exportConfig(scope: { all: true }) { bundle { id } } }',
      ]) {
        const result = await run(op, {}, ctx);
        expect(result.errors?.[0]?.extensions?.code).toBe('FORBIDDEN');
      }
    },
  );
});
