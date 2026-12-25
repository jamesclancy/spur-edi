import type { Role } from '@spur/domain';
import * as domain from '@spur/domain';
import { describe, expect, it } from 'vitest';
import {
  type BundleContent,
  buildBundleArchive,
  bundleKey,
  configDiff,
  diffHashOf,
} from '../src/bundles.ts';
import * as graphql from '../src/index.ts';
import { createMockWorld, FIXTURE_IDS as I } from '../src/mocks/fixtures.ts';
import type { World } from '../src/records.ts';
import { createStubContext, fixedClock, STUB_PRINCIPAL } from '../src/stub-context.ts';
import { run } from './helpers.ts';

// WP-522 bundle import diff and the bundle resolvers over the mock sources; the Postgres
// source is covered by apps/api/test/bundles.int.test.ts.

const [acme, globex] = I.tenant as unknown as [string, string];
const BUNDLE_A = '01940000-0000-7000-8000-00000000b001';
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

describe('WP-522 bundle storage and the WP-536 re-exports', () => {
  it('REQ-BLOB-001 bundles live under t/<tenantId>/bundles/<bundleId>.zip', () => {
    expect(bundleKey(acme, BUNDLE_A)).toBe(`t/${acme}/bundles/${BUNDLE_A}.zip`);
  });

  // The archive format moved to @spur/domain (SPEC-Q-571); its tests are in
  // packages/domain/test/bundle-archive.test.ts. This package re-exports it for one release.
  it('REQ-API-009 WP-536 the archive names re-exported here are the @spur/domain ones', () => {
    expect(graphql.buildBundleArchive).toBe(domain.buildBundleArchive);
    expect(graphql.readBundleArchive).toBe(domain.readBundleArchive);
    expect(graphql.canonicalJson).toBe(domain.canonicalJson);
    expect(graphql.BUNDLE_FILES).toBe(domain.BUNDLE_FILES);
    expect(graphql.BUNDLE_FORMAT_VERSION).toBe(domain.BUNDLE_FORMAT_VERSION);
    expect(graphql.BUNDLE_MAX_BYTES).toBe(domain.BUNDLE_MAX_BYTES);
    expect(graphql.BUNDLE_MAX_UNZIPPED_BYTES).toBe(domain.BUNDLE_MAX_UNZIPPED_BYTES);
  });

  it('REQ-API-009 WP-536 an archive built here reads back with @spur/domain', () => {
    const { bytes, manifest } = buildBundleArchive(content(), meta(BUNDLE_A, FIXED));
    expect(domain.readBundleArchive(bytes)).toEqual({
      ok: true,
      manifest,
      content: JSON.parse(JSON.stringify(content())),
    });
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
});
