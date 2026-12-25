import { createHash } from 'node:crypto';
import type { Role } from '@spur/domain';
import { unzipSync, zipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import {
  BUNDLE_FILES,
  BUNDLE_MAX_BYTES,
  BUNDLE_MAX_UNZIPPED_BYTES,
  type BundleContent,
  buildBundleArchive,
  bundleKey,
  canonicalJson,
  configDiff,
  diffHashOf,
  readBundleArchive,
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

const empty = (): BundleContent => ({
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

/** An archive whose files are replaced after the manifest was built. */
function tampered(change: (files: Record<string, Uint8Array>) => void): Uint8Array {
  const files = unzipSync(buildBundleArchive(content(), meta(BUNDLE_A, FIXED)).bytes);
  change(files);
  return zipSync(files);
}
const utf8 = (value: unknown) => new Uint8Array(Buffer.from(JSON.stringify(value)));

describe('WP-522 reading an uploaded bundle', () => {
  it('Q-076 readBundleArchive reads an exported archive back', () => {
    const { bytes, manifest } = buildBundleArchive(content(), meta(BUNDLE_A, FIXED));
    const read = readBundleArchive(bytes);
    expect(read).toEqual({ ok: true, manifest, content: JSON.parse(JSON.stringify(content())) });
  });

  it.each([
    ['bytes that are not a zip', () => new Uint8Array([1, 2, 3]), 'not a zip archive'],
    [
      'a file changed after export',
      () => tampered((f) => (f['partners.json'] = utf8([{ code: 'EVIL' }]))),
      'partners.json does not match its manifest checksum',
    ],
    [
      'another format version',
      () =>
        tampered((f) => {
          const m = JSON.parse(Buffer.from(f['manifest.json'] as Uint8Array).toString());
          f['manifest.json'] = utf8({ ...m, formatVersion: 2 });
        }),
      'Unsupported bundle format version; expected 1',
    ],
    [
      'a file outside the format',
      () => tampered((f) => (f['secrets.json'] = utf8({}))),
      'holds files that are not part of the format',
    ],
    [
      'a missing entity file',
      () => tampered((f) => delete f['routes.json']),
      'The bundle has no routes.json',
    ],
  ])('Q-076 readBundleArchive refuses %s', (_, bytes, message) => {
    const read = readBundleArchive(bytes());
    expect(read.ok).toBe(false);
    expect(read.ok ? '' : read.message).toContain(message);
  });
});

describe('WP-522 canonical import diff', () => {
  it('AC2 every entity is a create into an empty tenant, and nothing once equal', () => {
    const changes = configDiff(content(), empty(), 'all');
    expect(changes.map((c) => [c.entityType, c.code, c.action])).toEqual([
      ['partner', 'BIGBOX', 'create'],
      ['partner', 'RETAILCO', 'create'],
      ['channel', 'AS2-IN', 'create'],
    ]);
    expect(changes[0]).toMatchObject({ before: null, after: content().partners[0] });
    expect(configDiff(content(), content(), 'all')).toEqual([]);
  });

  it('AC2 an update carries before and after; key order is not a change', () => {
    const target = content();
    target.partners = [
      { name: 'Big Box', code: 'BIGBOX', attributes: { a: { b: 3, y: 2 }, z: 1 } },
      { code: 'RETAILCO', name: 'Old name' },
    ];
    expect(configDiff(content(), target, 'selected')).toEqual([
      {
        entityType: 'partner',
        code: 'RETAILCO',
        action: 'update',
        before: { code: 'RETAILCO', name: 'Old name' },
        after: { code: 'RETAILCO', name: 'Retail Co' },
      },
    ]);
  });

  it('Q-076 Q-074 only an all bundle deletes, and only active entities that can deactivate', () => {
    const target = content();
    target.channels = [
      ...target.channels,
      { code: 'OLD', active: true },
      { code: 'GONE', active: false },
    ];
    target.codeLists = [{ code: 'UOM', name: 'Units' }];
    expect(configDiff(content(), target, 'selected')).toEqual([]);
    expect(configDiff(content(), target, 'all')).toEqual([
      {
        entityType: 'channel',
        code: 'OLD',
        action: 'delete',
        before: { code: 'OLD', active: true },
        after: null,
      },
    ]);
  });

  it('SPEC-Q-217 mappings keep target versions, ignore test cases and refuse a changed version', () => {
    const v = (version: number, source: string) => ({ version, source });
    const bundle = empty();
    bundle.mappings = [{ code: 'M', versions: [v(1, 'a'), v(2, 'b')], testCases: [{ name: 't' }] }];
    const target = empty();
    target.mappings = [{ code: 'M', versions: [v(1, 'a'), v(3, 'c')], testCases: [] }];
    expect(configDiff(bundle, target, 'all')).toEqual([
      {
        entityType: 'mapping',
        code: 'M',
        action: 'update',
        before: { code: 'M', versions: [v(1, 'a'), v(3, 'c')] },
        after: { code: 'M', versions: [v(1, 'a'), v(2, 'b'), v(3, 'c')] },
      },
    ]);
    target.mappings = [{ code: 'M', versions: [v(1, 'a'), v(2, 'b'), v(3, 'c')] }];
    expect(configDiff(bundle, target, 'all')).toEqual([]);
    target.mappings = [{ code: 'M', versions: [v(1, 'changed')] }];
    expect(() => configDiff(bundle, target, 'all')).toThrow(/version 1 differs/);
  });

  it('AC3 the diff hash is stable and changes with the target configuration', () => {
    const a = configDiff(content(), empty(), 'all');
    expect(diffHashOf(a)).toMatch(/^[0-9a-f]{64}$/);
    expect(diffHashOf(configDiff(content(), empty(), 'all'))).toBe(diffHashOf(a));
    const target = empty();
    target.partners = [{ code: 'BIGBOX', name: 'Changed' }];
    expect(diffHashOf(configDiff(content(), target, 'all'))).not.toBe(diffHashOf(a));
  });
});

const BUNDLE_KEY = `t/${acme}/uploads/config_bundle/01940000-0000-7000-8000-00000000c0de`;

describe('WP-522 import resolvers', () => {
  it.each([
    ['another tenant', `t/${globex}/uploads/config_bundle/01940000-0000-7000-8000-00000000c0de`],
    ['another purpose', `t/${acme}/uploads/sample/01940000-0000-7000-8000-00000000c0de`],
    ['a malformed key', 'k'],
  ])('AC6 REQ-SEC-001 an upload key of %s is refused by preview and apply', async (_, key) => {
    const world = createMockWorld();
    const ctx = as('admin', world);
    const preview = await run(
      'mutation ($k: String!) { previewConfigImport(uploadKey: $k) { diffHash } }',
      { k: key },
      ctx,
    );
    expect(preview.errors?.[0]).toMatchObject({
      message: 'Not an upload key of this tenant and purpose',
      extensions: { code: 'BAD_USER_INPUT' },
    });
    const apply = await run(
      'mutation ($k: String!) { applyConfigImport(uploadKey: $k, expectedDiffHash: "h") { run { id } errors { field code } } }',
      { k: key },
      ctx,
    );
    expect(apply.data?.applyConfigImport).toEqual({
      run: null,
      errors: [{ field: ['uploadKey'], code: 'FIELD_INVALID' }],
    });
    expect(world.data[acme]?.runs.length).toBe(createMockWorld().data[acme]?.runs.length);
  });

  it('AC3 the mock apply with a stale hash is a CONFLICT UserError', async () => {
    const result = await run(
      'mutation ($k: String!) { applyConfigImport(uploadKey: $k, expectedDiffHash: "stale") { run { id } errors { field code } } }',
      { k: BUNDLE_KEY },
      as('admin'),
    );
    expect(result.data?.applyConfigImport).toEqual({
      run: null,
      errors: [{ field: ['expectedDiffHash'], code: 'CONFLICT' }],
    });
  });
});

/** Sets the declared uncompressed size of one zip entry, in its local and central headers. */
function declareSize(zip: Uint8Array, name: string, size: number): Uint8Array {
  const out = new Uint8Array(zip);
  const view = new DataView(out.buffer);
  const nameBytes = Buffer.from(name);
  for (let i = 0; i + 46 < out.length; i++) {
    const sig = view.getUint32(i, true);
    const local = sig === 0x04034b50;
    const central = sig === 0x02014b50;
    if (!local && !central) continue;
    const nameAt = i + (local ? 30 : 46);
    const length = view.getUint16(i + (local ? 26 : 28), true);
    if (
      length === nameBytes.length &&
      nameBytes.equals(Buffer.from(out.subarray(nameAt, nameAt + length)))
    ) {
      view.setUint32(i + (local ? 22 : 24), size, true);
    }
  }
  return out;
}

describe('WP-522 REQ-SEC-003 upload limits and integrity', () => {
  it('SPEC-Q-217 a staged bundle over 64 MiB is refused before it is unpacked', () => {
    const read = readBundleArchive(new Uint8Array(BUNDLE_MAX_BYTES + 1));
    expect(read).toEqual({ ok: false, message: 'The bundle is too large' });
  });

  it('SPEC-Q-217 entries declaring more than 256 MiB in total are refused without inflating', () => {
    const bytes = buildBundleArchive(content(), meta(BUNDLE_A, FIXED)).bytes;
    const huge = declareSize(bytes, 'partners.json', BUNDLE_MAX_UNZIPPED_BYTES + 1);
    expect(readBundleArchive(huge)).toEqual({ ok: false, message: 'The bundle is too large' });
  });

  it('REQ-SEC-003 an entry that understates its size fails its checksum', () => {
    const bytes = buildBundleArchive(content(), meta(BUNDLE_A, FIXED)).bytes;
    const read = readBundleArchive(declareSize(bytes, 'partners.json', 10));
    expect(read).toEqual({
      ok: false,
      message: 'partners.json does not match its manifest checksum',
    });
  });

  it('SPEC-Q-217 a file that repeats an entity code is refused', () => {
    const repeated = { ...content(), partners: [{ code: 'BIGBOX' }, { code: 'BIGBOX' }] };
    const bytes = buildBundleArchive(repeated, meta(BUNDLE_A, FIXED)).bytes;
    expect(readBundleArchive(bytes)).toEqual({
      ok: false,
      message: 'partners.json repeats an entity code',
    });
  });
});

describe('WP-522c Q-380 acknowledgement legs the bundle drops, and manifest warnings', () => {
  const leg = (route: string, seq: number) => ({
    acknowledgement: { kind: 'x12-997', when: 'always', outboundLeg: { route, seq } },
  });
  const noLeg = { acknowledgement: { kind: 'x12-997', when: 'always' } };
  const routeR = (...seqs: number[]) => ({
    code: 'R',
    name: 'R',
    outbound: seqs.map((seq) => ({ seq, channel: `OUT-${seq}` })),
  });
  const target = () => {
    const t = empty();
    t.partners = [
      { code: 'P', name: 'P', active: true, attributes: leg('R', 3) },
      { code: 'STAYS', name: 'Stays', active: true, attributes: leg('R', 2) },
      { code: 'ELSEWHERE', name: 'Elsewhere', active: true, attributes: leg('S', 3) },
    ];
    t.routes = [routeR(1, 2, 3), { code: 'S', name: 'S', outbound: [{ seq: 3 }] }];
    return t;
  };
  const bundleOfR = (...seqs: number[]) => {
    const b = empty();
    b.routes = [routeR(...seqs)];
    return b;
  };

  it('Q-380 AC1 a lost acknowledgement leg is cleared and listed as an update', () => {
    const changes = configDiff(bundleOfR(1, 2), target(), 'selected');
    expect(changes).toEqual([
      {
        entityType: 'partner',
        code: 'P',
        action: 'update',
        before: { code: 'P', name: 'P', active: true, attributes: leg('R', 3) },
        after: { code: 'P', name: 'P', active: true, attributes: noLeg },
      },
      {
        entityType: 'route',
        code: 'R',
        action: 'update',
        before: routeR(1, 2, 3),
        after: routeR(1, 2),
      },
    ]);
  });

  it('Q-380 AC4 a partner whose seq is still on the new route gets no update', () => {
    const changes = configDiff(bundleOfR(1, 2, 3, 4), target(), 'selected');
    expect(changes.map((c) => `${c.action} ${c.entityType} ${c.code}`)).toEqual(['update route R']);
  });

  it('Q-380 AC5 a partner the bundle lists is compared as today, never cleared', () => {
    const bundle = bundleOfR(1, 2);
    bundle.partners = [{ code: 'P', name: 'P renamed', active: true, attributes: leg('R', 3) }];
    const changes = configDiff(bundle, target(), 'selected');
    expect(changes.find((c) => c.code === 'P')).toEqual({
      entityType: 'partner',
      code: 'P',
      action: 'update',
      before: { code: 'P', name: 'P', active: true, attributes: leg('R', 3) },
      after: { code: 'P', name: 'P renamed', active: true, attributes: leg('R', 3) },
    });
    expect(changes.filter((c) => c.entityType === 'partner')).toHaveLength(1);
  });

  it('Q-380 SPEC-Q-430 an all bundle deletes an active partner rather than updating it', () => {
    const changes = configDiff(bundleOfR(1, 2), target(), 'all');
    expect(changes.filter((c) => c.code === 'P').map((c) => c.action)).toEqual(['delete']);
    const inactive = target();
    inactive.partners = inactive.partners.map((p) => ({ ...p, active: false }));
    expect(
      configDiff(bundleOfR(1, 2), inactive, 'all')
        .filter((c) => c.code === 'P')
        .map((c) => c.action),
    ).toEqual(['update']);
  });

  it('Q-380 AC3 the diff hash covers the cleared partner', () => {
    const without = target();
    without.partners = without.partners.filter((p) => p.code !== 'P');
    const routeOnly = configDiff(bundleOfR(1, 2), without, 'selected');
    const withP = configDiff(bundleOfR(1, 2), target(), 'selected');
    expect(diffHashOf(withP)).not.toBe(diffHashOf(routeOnly));
  });

  it('Q-380 AC6 dangling legs are written sorted into the manifest, and only when there are some', () => {
    const { bytes, manifest } = buildBundleArchive(content(), meta(BUNDLE_A, FIXED), {
      danglingAckLegs: ['Q', 'BIGBOX', 'Q'],
    });
    expect(manifest.warnings).toEqual({ danglingAckLegs: ['BIGBOX', 'Q'] });
    const written = JSON.parse(
      Buffer.from(unzipSync(bytes)['manifest.json'] as Uint8Array).toString(),
    );
    expect(written.warnings).toEqual({ danglingAckLegs: ['BIGBOX', 'Q'] });
    for (const warnings of [undefined, {}, { danglingAckLegs: [] }]) {
      const built = buildBundleArchive(content(), meta(BUNDLE_A, FIXED), warnings);
      expect('warnings' in built.manifest).toBe(false);
      expect(text(unzipSync(built.bytes)['manifest.json'])).not.toContain('warnings');
      expect(
        Buffer.from(built.bytes).equals(
          Buffer.from(buildBundleArchive(content(), meta(BUNDLE_A, FIXED)).bytes),
        ),
      ).toBe(true);
    }
  });

  it('Q-380 AC7 a manifest with or without warnings reads back, format version 1', () => {
    const old = readBundleArchive(buildBundleArchive(content(), meta(BUNDLE_A, FIXED)).bytes);
    expect(old.ok && old.manifest.warnings).toBeUndefined();
    expect(old.ok && old.manifest.formatVersion).toBe(1);
    const warned = readBundleArchive(
      buildBundleArchive(content(), meta(BUNDLE_A, FIXED), { danglingAckLegs: ['Q'] }).bytes,
    );
    expect(warned.ok && warned.manifest).toMatchObject({
      formatVersion: 1,
      warnings: { danglingAckLegs: ['Q'] },
    });
  });
});

const text = (bytes: Uint8Array | undefined) => Buffer.from(bytes ?? []).toString('utf8');
