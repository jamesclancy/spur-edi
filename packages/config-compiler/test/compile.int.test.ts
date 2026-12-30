import { randomBytes } from 'node:crypto';
import { createMemoryTrackingStore, MemorySecretStore, TestClock } from '@spur/adapters-local';
import {
  createDbClient,
  type Database,
  migrateUp,
  SEED_IDS,
  seed,
  type TenantTx,
  withTenant,
} from '@spur/db';
import {
  channel,
  codeList,
  codeListEntry,
  configSnapshot,
  envelopeProfile,
  grammar,
  mapping,
  mappingVersion,
  partner,
  partnerGroup,
  partnerGroupMember,
  partnerIdentifier,
  route,
  routeInbound,
  routeOutbound,
  tenant,
  translationRule,
} from '@spur/db/schema';
import { findSecretKeys } from '@spur/domain';
import type { CompiledConfig } from '@spur/ports';
import { and, eq } from 'drizzle-orm';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { canonicalJson } from '../src/canonical.ts';
import { compileTenantConfig } from '../src/compile.ts';
import { publishTenantConfig } from '../src/publish.ts';
import { BlobConfigSnapshots, snapshotKey } from '../src/snapshots.ts';
import { SpyBlobStore } from './helpers.ts';

// One migrated, seeded database for this file (Testcontainers PostgreSQL on a random port).
// The compiler connects as spur_app, so row-level security applies (REQ-DB-001). Both seed
// tenants get the same configuration graph with identical codes (AC7).

const ACME = SEED_IDS.tenants.acme;
const GLOBEX = SEED_IDS.tenants.globex;
type Slug = 'acme' | 'globex';
const TENANT: Record<Slug, string> = { acme: ACME, globex: GLOBEX };

/** Deterministic id of graph row `n` of a tenant. */
const gid = (slug: Slug, n: number) =>
  `0194bbbb-0000-7000-8${slug === 'acme' ? 1 : 2}00-${n.toString().padStart(12, '0')}`;
const SHARED_GRAMMAR = '0194bbbb-0000-7000-8000-000000000001';
const SECRET_VALUE = `never-in-a-snapshot-${randomBytes(8).toString('hex')}`;

const G = {
  channelIn: 1,
  channelOut: 2,
  route: 3,
  inbound: 4,
  outbound: 5,
  mapping: 6,
  v1: 7,
  v2: 8,
  vDraft: 9,
  rulePinned: 10,
  ruleLatest: 11,
  codeList: 12,
  profile: 13,
  grammar: 14,
  grammarDraft: 15,
  v4: 16,
  grammar2: 17,
  identifier: 18,
  ruleInactive: 19,
  channelInactive: 20,
} as const;

const clock = new TestClock('2026-12-21T12:00:00.000Z');
const blobs = new SpyBlobStore();
const tracking = createMemoryTrackingStore({ clock });
const snapshots = new BlobConfigSnapshots({ blobs, tracking });

let ownerPg: pg.Client;
let app: { db: Database; close(): Promise<void> };
let owner: { db: Database; close(): Promise<void> };

async function insertGraph(db: Database, slug: Slug): Promise<void> {
  const t = TENANT[slug];
  const id = (n: number) => gid(slug, n);
  const self = SEED_IDS.partners[slug].self;
  const retailco = SEED_IDS.partners[slug].retailco;
  await withTenant(db, t, async (tx) => {
    await tx.insert(channel).values([
      {
        id: id(G.channelIn),
        tenantId: t,
        code: 'SFTP-IN',
        name: 'SFTP in',
        direction: 'in',
        type: 'sftp',
        settings: { host: 'sftp.example', path: '/in' },
        secretRef: `channel/${slug}-sftp`,
        scheduleCron: '*/5 * * * *',
        timezone: 'UTC',
        archive: true,
        active: true,
      },
      {
        id: id(G.channelOut),
        tenantId: t,
        code: 'HTTP-OUT',
        name: 'HTTP out',
        direction: 'out',
        type: 'http',
        settings: { url: 'https://partner.example/edi' },
        timezone: 'Europe/Berlin',
        filenameTemplate: '{controlRef}.edi',
        archive: false,
        active: true,
      },
      {
        id: id(G.channelInactive),
        tenantId: t,
        code: 'OLD',
        name: 'Retired channel',
        direction: 'out',
        type: 'http',
        settings: {},
        timezone: 'UTC',
        archive: false,
        active: false,
      },
    ]);
    await tx.insert(envelopeProfile).values({
      id: id(G.profile),
      tenantId: t,
      partnerId: retailco,
      editype: 'edifact',
      settings: { editype: 'edifact', applicationReference: 'ORDERS' },
    });
    await tx.insert(route).values({
      id: id(G.route),
      tenantId: t,
      code: 'ORDERS',
      name: 'Orders in',
      mode: 'translate',
      active: true,
      settings: {},
    });
    await tx.insert(routeInbound).values({
      id: id(G.inbound),
      tenantId: t,
      routeId: id(G.route),
      channelId: id(G.channelIn),
      editype: 'edifact',
      messageType: 'ORDERS',
      fixedToPartnerId: self,
      unknownPartnerPolicy: 'error',
      seq: 1,
    });
    await tx.insert(routeOutbound).values({
      id: id(G.outbound),
      tenantId: t,
      routeId: id(G.route),
      channelId: id(G.channelOut),
      editype: 'json',
      toPartnerId: retailco,
      testIndicator: 'false',
      envelopeProfileId: id(G.profile),
      mergePolicy: { kind: 'none' },
      seq: 1,
    });
    await tx.insert(mapping).values({
      id: id(G.mapping),
      tenantId: t,
      code: 'ORDERS-JSON',
      name: 'Orders to JSON',
      fromEditype: 'edifact',
      fromMessageType: 'ORDERS',
      toEditype: 'json',
      toMessageType: 'order',
    });
    const version = (n: number, v: number, status: 'draft' | 'published') => ({
      id: id(n),
      tenantId: t,
      mappingId: id(G.mapping),
      version: v,
      source: `export default ${v};`,
      compiledJs: `var m=${v};`,
      sourceMap: `{"version":3,"v":${v}}`,
      sdkVersion: '1.0.0',
      sourceHash: `hash-${v}`,
      status,
      createdBy: SEED_IDS.users.developer,
      createdAt: clock.now(),
    });
    await tx
      .insert(mappingVersion)
      .values([
        version(G.v1, 1, 'published'),
        version(G.v2, 2, 'published'),
        version(G.vDraft, 3, 'draft'),
      ]);
    await tx
      .update(mapping)
      .set({ currentVersionId: id(G.vDraft) })
      .where(eq(mapping.id, id(G.mapping)));
    const rule = (n: number, extra: Partial<typeof translationRule.$inferInsert>) => ({
      id: id(n),
      tenantId: t,
      fromEditype: 'edifact',
      fromMessageType: 'ORDERS',
      mappingId: id(G.mapping),
      active: true,
      ...extra,
    });
    await tx
      .insert(translationRule)
      .values([
        rule(G.rulePinned, { fromPartnerId: retailco, pinnedVersionId: id(G.v1), priority: 5 }),
        rule(G.ruleLatest, { alt: 'b' }),
        rule(G.ruleInactive, { alt: 'c', active: false }),
      ]);
    await tx.insert(codeList).values({
      id: id(G.codeList),
      tenantId: t,
      code: 'uom',
      name: 'Units of measure',
      columns: ['x12'],
      updatedAt: clock.now(),
    });
    await tx.insert(codeListEntry).values([
      { tenantId: t, listId: id(G.codeList), key: 'PCE', values: { x12: 'EA' } },
      { tenantId: t, listId: id(G.codeList), key: 'KGM', values: { x12: 'KG' } },
    ]);
    await tx.insert(grammar).values([
      {
        id: id(G.grammar),
        tenantId: t,
        editype: 'edifact',
        messageType: 'ORDERS',
        version: 1,
        status: 'published',
        extendsId: SHARED_GRAMMAR,
        body: { grammar: 1, note: slug },
        checksum: `g-${slug}-1`,
      },
      {
        id: id(G.grammarDraft),
        tenantId: t,
        editype: 'edifact',
        messageType: 'DESADV',
        version: 1,
        status: 'draft',
        body: { grammar: 1 },
        checksum: `g-${slug}-draft`,
      },
    ]);
  });
}

beforeAll(async () => {
  const server = inject('pg');
  const name = `spur_cc_${randomBytes(6).toString('hex')}`;
  const base = { host: server.host, port: server.port };
  const admin = new pg.Client({
    ...base,
    database: 'postgres',
    user: 'postgres',
    password: server.superuserPassword,
  });
  await admin.connect();
  try {
    await admin.query(`CREATE DATABASE ${name} OWNER spur_owner`);
  } finally {
    await admin.end();
  }
  const ownerConfig = {
    ...base,
    database: name,
    user: 'spur_owner',
    password: server.ownerPassword,
  };
  ownerPg = new pg.Client(ownerConfig);
  await ownerPg.connect();
  await migrateUp(ownerPg);
  owner = createDbClient(ownerConfig);
  app = createDbClient({ ...base, database: name, user: 'spur_app', password: server.appPassword });
  await seed(owner.db);
  await ownerPg.query(
    `INSERT INTO grammar (id, tenant_id, editype, message_type, version, status, body, checksum)
     VALUES ($1, NULL, 'edifact', 'ORDERS', 1, 'published', '{"grammar":1}', 'shared-1'),
            ($2, NULL, 'edifact', 'INVOIC', 1, 'retired', '{"grammar":1}', 'shared-retired')`,
    [SHARED_GRAMMAR, '0194bbbb-0000-7000-8000-000000000002'],
  );
  await insertGraph(app.db, 'acme');
  await insertGraph(app.db, 'globex');
});

afterAll(async () => {
  await app?.close();
  await owner?.close();
  await ownerPg?.end();
});

const deps = () => ({ db: app.db, snapshots, clock });

/** Ids of every row of `slug` in the tables the compiler reads, read under that tenant. */
async function rowIds(slug: Slug): Promise<string[]> {
  const t = TENANT[slug];
  return withTenant(app.db, t, async (tx) => {
    // One connection: the queries run one after another.
    const queries = [
      () => tx.select({ id: partner.id }).from(partner),
      () => tx.select({ id: partnerIdentifier.id }).from(partnerIdentifier),
      () => tx.select({ id: partnerGroup.id }).from(partnerGroup),
      () => tx.select({ id: envelopeProfile.id }).from(envelopeProfile),
      () => tx.select({ id: grammar.id }).from(grammar).where(eq(grammar.tenantId, t)),
      () => tx.select({ id: mapping.id }).from(mapping),
      () => tx.select({ id: mappingVersion.id }).from(mappingVersion),
      () => tx.select({ id: translationRule.id }).from(translationRule),
      () => tx.select({ id: codeList.id }).from(codeList),
      () => tx.select({ id: channel.id }).from(channel),
      () => tx.select({ id: route.id }).from(route),
      () => tx.select({ id: routeInbound.id }).from(routeInbound),
      () => tx.select({ id: routeOutbound.id }).from(routeOutbound),
    ];
    const lists: { id: string }[][] = [];
    for (const query of queries) lists.push(await query());
    return lists.flat().map((r) => r.id);
  });
}

async function snapshotRow(slug: Slug, version: number) {
  const t = TENANT[slug];
  const [row] = await withTenant(app.db, t, (tx) =>
    tx
      .select()
      .from(configSnapshot)
      .where(and(eq(configSnapshot.tenantId, t), eq(configSnapshot.version, version))),
  );
  return row;
}

/**
 * Applies one change for acme, publishes, and checks REQ-ARC-006: the version goes up by one,
 * a config_snapshot row records it, and the new snapshot is what `current` returns.
 */
async function changeAndPublish(
  change: (db: TenantTx) => Promise<unknown>,
): Promise<CompiledConfig> {
  const before = (await tracking.getConfigPointer(ACME))?.version ?? 0;
  await withTenant(app.db, ACME, (tx) => change(tx));
  clock.advanceSeconds(1);
  const published = await publishTenantConfig(deps(), ACME);
  expect(published.version).toBe(before + 1);
  expect(published.blobKey).toBe(snapshotKey(ACME, before + 1));
  const row = await snapshotRow('acme', before + 1);
  expect(row).toEqual({
    tenantId: ACME,
    version: before + 1,
    blobKey: snapshotKey(ACME, before + 1),
    checksum: published.checksum,
    createdAt: clock.now(),
  });
  const current = await snapshots.current(ACME);
  expect(current.version).toBe(before + 1);
  expect(current.checksum).toBe(published.checksum);
  return current;
}

describe('WP-012 compile against PostgreSQL', () => {
  it('REQ-ARC-006 WP-012 AC1 compiling the seed tenant twice gives byte-identical JSON and the same checksum', async () => {
    const first = await compileTenantConfig(app.db, ACME, clock);
    const second = await compileTenantConfig(app.db, ACME, clock);
    expect(canonicalJson(second)).toBe(canonicalJson(first));
    expect(second.checksum).toBe(first.checksum);
    expect(first.checksum).toMatch(/^[0-9a-f]{64}$/);
  });

  it('REQ-ARC-006 WP-012 the snapshot holds every section of REQ-ARC-006 and Q-006', async () => {
    const c = await compileTenantConfig(app.db, ACME, clock);
    expect(c.tenantId).toBe(ACME);
    expect(c.partners.map((p) => p.code)).toEqual(['BIGBOX', 'RETAILCO', 'SELF']);
    expect(c.partners.find((p) => p.code === 'RETAILCO')).toMatchObject({
      identifiers: [{ standard: 'edifact', qualifier: '14', value: '4000000000002' }],
      groupIds: [SEED_IDS.groups.acme],
    });
    expect(c.partnerGroups).toEqual([
      {
        id: SEED_IDS.groups.acme,
        code: 'TRADING',
        name: 'Trading partners',
        partnerIds: [SEED_IDS.partners.acme.retailco, SEED_IDS.partners.acme.bigbox].sort(),
      },
    ]);
    expect(c.routes).toHaveLength(1);
    expect(c.routes[0]?.inbound.map((l) => l.id)).toEqual([gid('acme', G.inbound)]);
    expect(c.routes[0]?.outbound[0]).toMatchObject({
      testIndicator: false,
      mergePolicy: { kind: 'none' },
      envelopeProfileId: gid('acme', G.profile),
    });
    expect(c.envelopeProfiles.map((e) => e.id)).toEqual([gid('acme', G.profile)]);
    expect(c.codeLists).toEqual([
      {
        id: gid('acme', G.codeList),
        code: 'uom',
        name: 'Units of measure',
        columns: ['x12'],
        entries: { KGM: { x12: 'KG' }, PCE: { x12: 'EA' } },
      },
    ]);
    expect(c.channels.map((ch) => ch.code)).toEqual(['HTTP-OUT', 'SFTP-IN']);
    expect(c.grammars.map((g) => g.id)).toEqual([SHARED_GRAMMAR, gid('acme', G.grammar)]);
  });

  it('REQ-ARC-006 WP-012 drafts, inactive rows, users, API keys and retired grammars are left out', async () => {
    const json = canonicalJson(await compileTenantConfig(app.db, ACME, clock));
    for (const excluded of [
      gid('acme', G.ruleInactive),
      gid('acme', G.channelInactive),
      gid('acme', G.grammarDraft),
      '0194bbbb-0000-7000-8000-000000000002',
      SEED_IDS.apiKeys.acme,
      ...Object.values(SEED_IDS.users),
    ]) {
      expect(json).not.toContain(excluded);
    }
  });

  it('WP-822 AC2 REQ-ARC-006 archived rows of every kind are left out (CR-087)', async () => {
    const at = new Date('2026-12-20T00:00:00Z');
    const archived = [
      gid('acme', G.codeList),
      gid('acme', G.grammar),
      gid('acme', G.channelIn),
      gid('acme', G.profile),
      SEED_IDS.groups.acme,
      SEED_IDS.partners.acme.bigbox,
    ];
    class Rollback extends Error {}
    await expect(
      withTenant(app.db, ACME, async (tx) => {
        await tx
          .update(codeList)
          .set({ archivedAt: at })
          .where(eq(codeList.id, archived[0] as string));
        await tx
          .update(grammar)
          .set({ archivedAt: at })
          .where(eq(grammar.id, archived[1] as string));
        await tx
          .update(channel)
          .set({ archivedAt: at })
          .where(eq(channel.id, archived[2] as string));
        await tx
          .update(envelopeProfile)
          .set({ archivedAt: at })
          .where(eq(envelopeProfile.id, archived[3] as string));
        await tx
          .update(partnerGroup)
          .set({ archivedAt: at })
          .where(eq(partnerGroup.id, archived[4] as string));
        await tx
          .update(partner)
          .set({ archivedAt: at })
          .where(eq(partner.id, archived[5] as string));
        // The nested transaction of the compiler is a savepoint of this one.
        const c = await compileTenantConfig(tx as unknown as Database, ACME, clock);
        expect(c.codeLists).toEqual([]);
        expect(c.grammars.map((g) => g.id)).toEqual([SHARED_GRAMMAR]);
        expect(c.channels.map((ch) => ch.code)).toEqual(['HTTP-OUT']);
        expect(c.envelopeProfiles).toEqual([]);
        expect(c.partnerGroups).toEqual([]);
        expect(c.partners.map((p) => p.code)).toEqual(['RETAILCO', 'SELF']);
        const json = canonicalJson(c);
        for (const id of archived) expect(json).not.toContain(id);
        throw new Rollback();
      }),
    ).rejects.toBeInstanceOf(Rollback);
  });

  it('REQ-SCR-010 WP-012 AC5 rules use the pinned version when pinned, else the latest published; drafts never appear', async () => {
    const c = await compileTenantConfig(app.db, ACME, clock);
    const rules = new Map(c.translationRules.map((r) => [r.id, r.mappingVersionId]));
    expect(rules.get(gid('acme', G.rulePinned))).toBe(gid('acme', G.v1));
    expect(rules.get(gid('acme', G.ruleLatest))).toBe(gid('acme', G.v2));
    expect(c.mappingBundles.map((b) => [b.version, b.mappingVersionId])).toEqual([
      [1, gid('acme', G.v1)],
      [2, gid('acme', G.v2)],
    ]);
    expect(c.mappingBundles[1]).toMatchObject({
      compiledJs: 'var m=2;',
      sourceMap: '{"version":3,"v":2}',
      sdkVersion: '1.0.0',
      sourceHash: 'hash-2',
    });
    const json = canonicalJson(c);
    expect(json).not.toContain(gid('acme', G.vDraft));
    expect(json).not.toContain('var m=3;');
  });

  it('REQ-DB-006 WP-012 AC6 no secret value and no secret-named key reaches the snapshot', async () => {
    const secrets = new MemorySecretStore();
    const ref = await secrets.put('channel/acme-sftp', { password: SECRET_VALUE });
    const c = await compileTenantConfig(app.db, ACME, clock);
    expect(c.channels.find((ch) => ch.code === 'SFTP-IN')?.secretRef).toBe(ref);
    const json = canonicalJson(c);
    expect(json).not.toContain(SECRET_VALUE);
    expect(findSecretKeys(JSON.parse(json))).toEqual([]);
    expect(await secrets.get(ref)).toEqual({ password: SECRET_VALUE });
  });

  it('REQ-DB-001 WP-012 AC7 a snapshot of tenant A holds no row of tenant B, though B uses the same codes', async () => {
    const acmeJson = canonicalJson(await compileTenantConfig(app.db, ACME, clock));
    const globexJson = canonicalJson(await compileTenantConfig(app.db, GLOBEX, clock));
    const acmeIds = await rowIds('acme');
    const globexIds = await rowIds('globex');
    expect(globexIds.length).toBeGreaterThan(20);
    for (const id of globexIds) expect(acmeJson).not.toContain(id);
    for (const id of acmeIds) expect(globexJson).not.toContain(id);
    expect(acmeJson).not.toContain(GLOBEX);
    expect(globexJson).not.toContain(ACME);
    expect(acmeJson).toContain(SHARED_GRAMMAR);
    expect(globexJson).toContain(SHARED_GRAMMAR);
  });
});

describe('WP-012 AC2 snapshot rebuilt on every config change', () => {
  const A = (n: number) => gid('acme', n);

  it('REQ-ARC-006 WP-012 AC2 publishTenantConfig publishes version 1 and records it', async () => {
    const c = await changeAndPublish(async () => {});
    expect(c.version).toBe(1);
    expect(blobs.puts.at(-1)).toBe(snapshotKey(ACME, 1));
  });

  it('REQ-ARC-006 WP-012 AC2 snapshot rebuilt when a route changes', async () => {
    const c = await changeAndPublish((db) =>
      db
        .update(route)
        .set({ name: 'Orders v2' })
        .where(eq(route.id, A(G.route))),
    );
    expect(c.routes[0]?.name).toBe('Orders v2');
  });

  it('REQ-ARC-006 WP-012 AC2 snapshot rebuilt when an inbound leg changes', async () => {
    const c = await changeAndPublish((db) =>
      db
        .update(routeInbound)
        .set({ editype: 'auto', messageType: null })
        .where(eq(routeInbound.id, A(G.inbound))),
    );
    expect(c.routes[0]?.inbound[0]).not.toHaveProperty('editype');
    expect(c.routes[0]?.inbound[0]).not.toHaveProperty('messageType');
  });

  it('REQ-ARC-006 WP-012 AC2 snapshot rebuilt when an outbound leg changes', async () => {
    const c = await changeAndPublish((db) =>
      db
        .update(routeOutbound)
        .set({ testIndicator: 'true', mergePolicy: { kind: 'window', windowSeconds: 300 } })
        .where(eq(routeOutbound.id, A(G.outbound))),
    );
    expect(c.routes[0]?.outbound[0]).toMatchObject({
      testIndicator: true,
      mergePolicy: { kind: 'window', windowSeconds: 300 },
    });
  });

  it('REQ-ARC-006 WP-012 AC2 snapshot rebuilt when a translation rule changes', async () => {
    const c = await changeAndPublish((db) =>
      db
        .update(translationRule)
        .set({ priority: 9 })
        .where(eq(translationRule.id, A(G.rulePinned))),
    );
    expect(c.translationRules.find((r) => r.id === A(G.rulePinned))?.priority).toBe(9);
  });

  it('REQ-ARC-006 WP-012 AC2 snapshot rebuilt when a mapping changes', async () => {
    const c = await changeAndPublish((db) =>
      db
        .update(mapping)
        .set({ toMessageType: 'order-v2' })
        .where(eq(mapping.id, A(G.mapping))),
    );
    expect(c.mappingBundles.every((b) => b.toMessageType === 'order-v2')).toBe(true);
  });

  it('REQ-SCR-010 WP-012 AC2 snapshot rebuilt when a mapping version is published', async () => {
    const c = await changeAndPublish((db) =>
      db.insert(mappingVersion).values({
        id: A(G.v4),
        tenantId: ACME,
        mappingId: A(G.mapping),
        version: 4,
        source: 'export default 4;',
        compiledJs: 'var m=4;',
        sdkVersion: '1.0.0',
        sourceHash: 'hash-4',
        status: 'published',
        createdBy: SEED_IDS.users.developer,
        createdAt: clock.now(),
      }),
    );
    expect(c.translationRules.find((r) => r.id === A(G.ruleLatest))?.mappingVersionId).toBe(
      A(G.v4),
    );
    expect(c.translationRules.find((r) => r.id === A(G.rulePinned))?.mappingVersionId).toBe(
      A(G.v1),
    );
    expect(c.mappingBundles.find((b) => b.version === 4)).not.toHaveProperty('sourceMap');
  });

  it('REQ-ARC-006 WP-012 AC2 snapshot rebuilt when a grammar is published', async () => {
    const c = await changeAndPublish((db) =>
      db.insert(grammar).values({
        id: A(G.grammar2),
        tenantId: ACME,
        editype: 'edifact',
        messageType: 'ORDERS',
        version: 2,
        status: 'published',
        body: { grammar: 1, v: 2 },
        checksum: 'g-acme-2',
      }),
    );
    expect(c.grammars.map((g) => g.id)).toContain(A(G.grammar2));
  });

  it('REQ-CL-003 WP-012 AC2 snapshot rebuilt when a code list changes', async () => {
    const c = await changeAndPublish((db) =>
      db
        .update(codeList)
        .set({ name: 'UoM' })
        .where(eq(codeList.id, A(G.codeList))),
    );
    expect(c.codeLists[0]?.name).toBe('UoM');
  });

  it('REQ-CL-003 WP-012 AC2 snapshot rebuilt when a code list entry changes', async () => {
    const c = await changeAndPublish((db) =>
      db
        .update(codeListEntry)
        .set({ values: { x12: 'PC' } })
        .where(and(eq(codeListEntry.listId, A(G.codeList)), eq(codeListEntry.key, 'PCE'))),
    );
    expect(c.codeLists[0]?.entries.PCE).toEqual({ x12: 'PC' });
  });

  it('REQ-ARC-006 WP-012 AC2 snapshot rebuilt when an envelope profile changes', async () => {
    const c = await changeAndPublish((db) =>
      db
        .update(envelopeProfile)
        .set({ settings: { editype: 'edifact', applicationReference: 'ORDERS2' } })
        .where(eq(envelopeProfile.id, A(G.profile))),
    );
    expect(c.envelopeProfiles[0]?.settings).toEqual({
      editype: 'edifact',
      applicationReference: 'ORDERS2',
    });
  });

  it('REQ-ARC-006 WP-012 AC2 snapshot rebuilt when a partner changes', async () => {
    const c = await changeAndPublish((db) =>
      db
        .update(partner)
        .set({ name: 'BigBox Ltd', ackSlaMinutes: 30 })
        .where(eq(partner.id, SEED_IDS.partners.acme.bigbox)),
    );
    expect(c.partners.find((p) => p.code === 'BIGBOX')).toMatchObject({
      name: 'BigBox Ltd',
      ackSlaMinutes: 30,
    });
  });

  it('REQ-ARC-006 WP-012 AC2 snapshot rebuilt when a partner identifier is added', async () => {
    const c = await changeAndPublish((db) =>
      db.insert(partnerIdentifier).values({
        id: A(G.identifier),
        tenantId: ACME,
        partnerId: SEED_IDS.partners.acme.bigbox,
        standard: 'edifact',
        qualifier: '14',
        value: '4000000009999',
      }),
    );
    expect(c.partners.find((p) => p.code === 'BIGBOX')?.identifiers).toContainEqual({
      standard: 'edifact',
      qualifier: '14',
      value: '4000000009999',
    });
  });

  it('REQ-ARC-006 WP-012 AC2 snapshot rebuilt when a partner group changes', async () => {
    const c = await changeAndPublish((db) =>
      db
        .update(partnerGroup)
        .set({ name: 'Retail partners' })
        .where(eq(partnerGroup.id, SEED_IDS.groups.acme)),
    );
    expect(c.partnerGroups[0]?.name).toBe('Retail partners');
  });

  it('REQ-ARC-006 WP-012 AC2 snapshot rebuilt when a group membership changes', async () => {
    const c = await changeAndPublish((db) =>
      db.insert(partnerGroupMember).values({
        tenantId: ACME,
        groupId: SEED_IDS.groups.acme,
        partnerId: SEED_IDS.partners.acme.self,
      }),
    );
    expect(c.partnerGroups[0]?.partnerIds).toContain(SEED_IDS.partners.acme.self);
    expect(c.partners.find((p) => p.code === 'SELF')?.groupIds).toEqual([SEED_IDS.groups.acme]);
  });

  it('REQ-ARC-006 WP-012 AC2 snapshot rebuilt when a channel changes', async () => {
    const c = await changeAndPublish((db) =>
      db
        .update(channel)
        .set({ filenameTemplate: '{runId}-{controlRef}.edi' })
        .where(eq(channel.id, A(G.channelOut))),
    );
    expect(c.channels.find((ch) => ch.code === 'HTTP-OUT')?.filenameTemplate).toBe(
      '{runId}-{controlRef}.edi',
    );
  });

  it('REQ-ARC-006 WP-012 AC2 snapshot rebuilt when a partner is deactivated', async () => {
    const c = await changeAndPublish((db) =>
      db.update(partner).set({ active: false }).where(eq(partner.id, SEED_IDS.partners.acme.self)),
    );
    expect(c.partners.map((p) => p.code)).toEqual(['BIGBOX', 'RETAILCO']);
    expect(c.partnerGroups[0]?.partnerIds).not.toContain(SEED_IDS.partners.acme.self);
    // SPEC-Q-028: the inbound leg's fixed receiver was SELF, so the leg is dropped.
    expect(c.routes[0]?.inbound).toEqual([]);
    expect(canonicalJson(c)).not.toContain(SEED_IDS.partners.acme.self);
  });

  it('REQ-ARC-006 WP-012 AC2 snapshot rebuilt when a channel used by an outbound leg is deactivated', async () => {
    const c = await changeAndPublish((db) =>
      db
        .update(channel)
        .set({ active: false })
        .where(eq(channel.id, A(G.channelOut))),
    );
    expect(c.channels.map((ch) => ch.code)).toEqual(['SFTP-IN']);
    // SPEC-Q-028: the leg would point at a channel the snapshot lacks, so it is dropped.
    expect(c.routes[0]?.outbound).toEqual([]);
    expect(canonicalJson(c)).not.toContain(A(G.channelOut));
  });

  it('REQ-ARC-006 WP-012 AC2 every published version has its own object and globex is untouched', async () => {
    const pointer = await tracking.getConfigPointer(ACME);
    const version = pointer?.version ?? 0;
    expect(version).toBeGreaterThanOrEqual(15);
    const keys = Array.from({ length: version }, (_, i) => snapshotKey(ACME, i + 1));
    expect(blobs.puts.filter((k) => k.startsWith(`t/${ACME}/`))).toEqual(keys);
    expect(await tracking.getConfigPointer(GLOBEX)).toBeNull();
  });
});

describe('WP-012 publishTenantConfig serializes compile and publish per tenant', () => {
  it('REQ-ARC-006 WP-012 AC2 interleaved publishes leave the highest version holding the latest configuration', async () => {
    // Publish A compiles, then stalls before `publish`. Mutation B commits and publish B starts.
    // Without per-tenant serialization B would publish N+1 and the stalled A would then
    // publish its older configuration as N+2, which workers would keep.
    let reachedGate!: () => void;
    const atGate = new Promise<void>((resolve) => {
      reachedGate = resolve;
    });
    let openGate!: () => void;
    const gate = new Promise<void>((resolve) => {
      openGate = resolve;
    });
    const stalled = {
      publish: async (tenantId: string, config: CompiledConfig) => {
        reachedGate();
        await gate;
        return snapshots.publish(tenantId, config);
      },
      current: (tenantId: string) => snapshots.current(tenantId),
    };
    const before = (await tracking.getConfigPointer(ACME))?.version ?? 0;

    const publishA = publishTenantConfig({ db: app.db, snapshots: stalled, clock }, ACME);
    await atGate;
    await withTenant(app.db, ACME, (tx) =>
      tx
        .update(route)
        .set({ name: 'Orders latest' })
        .where(eq(route.id, gid('acme', G.route))),
    );
    let bDone = false;
    const publishB = publishTenantConfig(deps(), ACME).finally(() => {
      bDone = true;
    });
    // Give B time to finish if nothing holds it back, then let A go on.
    for (let i = 0; i < 20 && !bDone; i++) await new Promise((r) => setTimeout(r, 25));
    openGate();
    const [a, b] = await Promise.all([publishA, publishB]);

    expect([a.version, b.version].sort()).toEqual([before + 1, before + 2]);
    const latest = await snapshots.current(ACME);
    expect(latest.version).toBe(before + 2);
    expect(latest.routes[0]?.name).toBe('Orders latest');
    const fresh = await compileTenantConfig(app.db, ACME, clock);
    expect(latest.checksum).toBe(fresh.checksum);
    expect((await snapshotRow('acme', before + 2))?.checksum).toBe(fresh.checksum);
    expect((await snapshotRow('acme', before + 1))?.version).toBe(before + 1);
  });
});

describe('CR-032 acknowledgement deadline fallback against PostgreSQL', () => {
  const setDefault = (t: string, settings: Record<string, unknown>) =>
    withTenant(owner.db, t, (tx) => tx.update(tenant).set({ settings }).where(eq(tenant.id, t)));
  const minutes = (c: CompiledConfig) =>
    Object.fromEntries(c.partners.map((p) => [p.code, p.ackSlaMinutes]));

  it('REQ-ACK-004 REQ-ARC-006 WP-317 AC2 the partner number wins, then the own tenant default, then 1440', async () => {
    await withTenant(app.db, ACME, (tx) =>
      tx.update(partner).set({ ackSlaMinutes: 30 }).where(eq(partner.code, 'BIGBOX')),
    );
    await setDefault(ACME, {});
    await setDefault(GLOBEX, { defaultAckSlaMinutes: 5 });
    try {
      const plain = await compileTenantConfig(app.db, ACME, clock);
      // The seed partners have no deadline of their own; Globex's default is never used.
      expect(minutes(plain)).toMatchObject({ BIGBOX: 30, RETAILCO: 1440 });
      expect(minutes(await compileTenantConfig(app.db, GLOBEX, clock))).toMatchObject({
        RETAILCO: 5,
        SELF: 5,
      });

      await setDefault(ACME, { defaultAckSlaMinutes: 45 });
      const changed = await compileTenantConfig(app.db, ACME, clock);
      expect(minutes(changed)).toMatchObject({ BIGBOX: 30, RETAILCO: 45 });
      expect(changed.checksum).not.toBe(plain.checksum);
    } finally {
      await setDefault(ACME, {});
      await setDefault(GLOBEX, {});
    }
  });
});

// On globex: the acme graph is changed by the publish tests above.
describe('WP-318 hook references against PostgreSQL (SPEC-Q-385, SPEC-Q-386)', () => {
  const HOOK = {
    h1: 30,
    h1v1: 31,
    h1v2: 32,
    h2: 33,
    h2v1: 34,
    h3: 35,
    h3v1: 36,
    h3v2: 37,
    d: 38,
    dv1: 39,
  };
  const id = (n: number) => gid('globex', n);

  const hookRow = (n: number, code: string) => ({
    id: id(n),
    tenantId: GLOBEX,
    code,
    name: `Hook ${code}`,
    fromEditype: 'json',
    fromMessageType: 'hook',
    toEditype: 'json',
    toMessageType: 'hook',
  });
  const hookVersion = (n: number, mappingN: number, v: number, status: 'draft' | 'published') => ({
    id: id(n),
    tenantId: GLOBEX,
    mappingId: id(mappingN),
    version: v,
    source: 'export default defineHook({});',
    compiledJs: `var hook=${n};`,
    sdkVersion: '1.0.0',
    sourceHash: `hook-${n}`,
    status,
    createdBy: SEED_IDS.users.developer,
    createdAt: clock.now(),
  });

  const settingsOf = async () =>
    withTenant(app.db, GLOBEX, async (tx) => ({
      channel: (
        await tx
          .select()
          .from(channel)
          .where(eq(channel.id, id(G.channelOut)))
      )[0]?.settings,
      old: (
        await tx
          .select()
          .from(channel)
          .where(eq(channel.id, id(G.channelInactive)))
      )[0]?.settings,
      route: (
        await tx
          .select()
          .from(route)
          .where(eq(route.id, id(G.route)))
      )[0]?.settings,
      profile: (
        await tx
          .select()
          .from(envelopeProfile)
          .where(eq(envelopeProfile.id, id(G.profile)))
      )[0]?.settings,
    }));
  let original: Awaited<ReturnType<typeof settingsOf>>;

  const setHooks = (hooks: {
    channel?: unknown;
    old?: unknown;
    route?: unknown;
    profile?: unknown;
  }) =>
    withTenant(app.db, GLOBEX, async (tx) => {
      const merge = (base: unknown, extra: unknown) =>
        extra === undefined ? base : { ...(base as object), ...(extra as object) };
      await tx
        .update(channel)
        .set({ settings: merge(original.channel, hooks.channel) as Record<string, unknown> })
        .where(eq(channel.id, id(G.channelOut)));
      await tx
        .update(channel)
        .set({ settings: merge(original.old, hooks.old) as Record<string, unknown> })
        .where(eq(channel.id, id(G.channelInactive)));
      await tx
        .update(route)
        .set({ settings: merge(original.route, hooks.route) as Record<string, unknown> })
        .where(eq(route.id, id(G.route)));
      await tx
        .update(envelopeProfile)
        .set({ settings: merge(original.profile, hooks.profile) as Record<string, unknown> })
        .where(eq(envelopeProfile.id, id(G.profile)));
    });

  const ALL = {
    channel: { filenameHook: { mapping: 'H1' } },
    route: { outboundLegFilters: [{ seq: 1, hook: { mapping: 'H2' } }] },
    profile: { overrideHook: { mapping: 'H3' }, overridableFields: ['UNB.S002.0004'] },
  };

  const bundles = (c: CompiledConfig) =>
    c.mappingBundles.map((b) => [b.code, b.version, b.mappingVersionId]);

  async function compileError(): Promise<{ code: string; message: string; details: unknown }> {
    try {
      await compileTenantConfig(app.db, GLOBEX, clock);
    } catch (error) {
      return error as { code: string; message: string; details: unknown };
    }
    throw new Error('expected the compile to fail');
  }

  beforeAll(async () => {
    original = await settingsOf();
    await withTenant(app.db, GLOBEX, async (tx) => {
      await tx
        .insert(mapping)
        .values([
          hookRow(HOOK.h1, 'H1'),
          hookRow(HOOK.h2, 'H2'),
          hookRow(HOOK.h3, 'H3'),
          hookRow(HOOK.d, 'DRAFT-ONLY'),
        ]);
      await tx
        .insert(mappingVersion)
        .values([
          hookVersion(HOOK.h1v1, HOOK.h1, 1, 'published'),
          hookVersion(HOOK.h1v2, HOOK.h1, 2, 'published'),
          hookVersion(HOOK.h2v1, HOOK.h2, 1, 'published'),
          hookVersion(HOOK.h3v1, HOOK.h3, 1, 'published'),
          hookVersion(HOOK.h3v2, HOOK.h3, 2, 'draft'),
          hookVersion(HOOK.dv1, HOOK.d, 1, 'draft'),
        ]);
    });
  });

  afterAll(async () => {
    await setHooks({});
    await withTenant(app.db, GLOBEX, async (tx) => {
      for (const n of [HOOK.h1v1, HOOK.h1v2, HOOK.h2v1, HOOK.h3v1, HOOK.h3v2, HOOK.dv1]) {
        await tx.delete(mappingVersion).where(eq(mappingVersion.id, id(n)));
      }
      for (const n of [HOOK.h1, HOOK.h2, HOOK.h3, HOOK.d]) {
        await tx.delete(mapping).where(eq(mapping.id, id(n)));
      }
    });
  });

  it('REQ-ARC-006 REQ-SCR-010 Q-385 AC7 hooks named by a channel, a route and a profile reach mappingBundles at their latest published version', async () => {
    const plain = await compileTenantConfig(app.db, GLOBEX, clock);
    expect(plain.mappingBundles.map((b) => b.code)).toEqual(['ORDERS-JSON', 'ORDERS-JSON']);
    await setHooks(ALL);
    try {
      const c = await compileTenantConfig(app.db, GLOBEX, clock);
      expect(bundles(c)).toEqual([
        ['H1', 2, id(HOOK.h1v2)],
        ['H2', 1, id(HOOK.h2v1)],
        ['H3', 1, id(HOOK.h3v1)],
        ['ORDERS-JSON', 1, id(G.v1)],
        ['ORDERS-JSON', 2, id(G.v2)],
      ]);
      expect(c.mappingBundles[0]).toMatchObject({ compiledJs: `var hook=${HOOK.h1v2};` });
      expect(canonicalJson(c)).not.toContain(id(HOOK.h3v2));
      expect(c.routes[0]?.settings).toEqual(ALL.route);
      // AC9: the same configuration gives the same checksum.
      expect((await compileTenantConfig(app.db, GLOBEX, clock)).checksum).toBe(c.checksum);
    } finally {
      await setHooks({});
    }
  });

  it('REQ-SCR-010 Q-385 AC7 a hook mapping a rule pins at an older version appears once per version', async () => {
    await setHooks({ ...ALL, channel: { filenameHook: { mapping: 'ORDERS-JSON' } } });
    try {
      const c = await compileTenantConfig(app.db, GLOBEX, clock);
      expect(bundles(c)).toEqual([
        ['H2', 1, id(HOOK.h2v1)],
        ['H3', 1, id(HOOK.h3v1)],
        ['ORDERS-JSON', 1, id(G.v1)],
        ['ORDERS-JSON', 2, id(G.v2)],
      ]);
    } finally {
      await setHooks({});
    }
  });

  it('REQ-ARC-006 Q-385 AC8 an unknown code is CONFIG_INVALID naming entity and code, and the publish is refused', async () => {
    await setHooks({
      ...ALL,
      route: { outboundLegFilters: [{ seq: 1, hook: { mapping: 'NOPE' } }] },
    });
    try {
      const error = await compileError();
      expect(error.code).toBe('CONFIG_INVALID');
      expect(error.details).toEqual({
        entity: 'route',
        id: id(G.route),
        code: 'ORDERS',
        setting: 'outboundLegFilters[seq=1].hook',
        mapping: 'NOPE',
      });
      const before = await tracking.getConfigPointer(GLOBEX);
      await expect(publishTenantConfig(deps(), GLOBEX)).rejects.toMatchObject({
        code: 'CONFIG_INVALID',
      });
      expect(await tracking.getConfigPointer(GLOBEX)).toEqual(before);
    } finally {
      await setHooks({});
    }
  });

  it('REQ-ARC-006 Q-385 AC8 a mapping with only a draft is CONFIG_INVALID naming entity and code', async () => {
    await setHooks({ ...ALL, channel: { filenameHook: { mapping: 'DRAFT-ONLY' } } });
    try {
      const error = await compileError();
      expect(error.code).toBe('CONFIG_INVALID');
      expect(error.message).toBe(
        'Channel HTTP-OUT setting filenameHook names mapping DRAFT-ONLY, which has no published version',
      );
      expect(error.details).toMatchObject({ entity: 'channel', code: 'HTTP-OUT' });
    } finally {
      await setHooks({});
    }
  });

  it('REQ-ARC-006 Q-386 AC8 an outboundLegFilters seq the route lacks is CONFIG_INVALID naming route and seq', async () => {
    await setHooks({
      ...ALL,
      route: { outboundLegFilters: [{ seq: 4, hook: { mapping: 'H2' } }] },
    });
    try {
      const error = await compileError();
      expect(error.code).toBe('CONFIG_INVALID');
      expect(error.details).toEqual({
        entity: 'route',
        id: id(G.route),
        code: 'ORDERS',
        setting: 'outboundLegFilters',
        seq: 4,
      });
    } finally {
      await setHooks({});
    }
  });

  it('REQ-ARC-006 Q-385 AC8 an inactive channel or route is not checked', async () => {
    await setHooks({ ...ALL, old: { filenameHook: { mapping: 'NOPE' } } });
    const inactiveRoute = id(40);
    try {
      await withTenant(app.db, GLOBEX, (tx) =>
        tx.insert(route).values({
          id: inactiveRoute,
          tenantId: GLOBEX,
          code: 'RETIRED',
          name: 'Retired route',
          mode: 'translate',
          active: false,
          settings: { outboundLegFilters: [{ seq: 9, hook: { mapping: 'NOPE' } }] },
        }),
      );
      const c = await compileTenantConfig(app.db, GLOBEX, clock);
      expect(c.mappingBundles.map((b) => b.code)).toEqual([
        'H1',
        'H2',
        'H3',
        'ORDERS-JSON',
        'ORDERS-JSON',
      ]);
    } finally {
      await withTenant(app.db, GLOBEX, (tx) => tx.delete(route).where(eq(route.id, inactiveRoute)));
      await setHooks({});
    }
  });
});
