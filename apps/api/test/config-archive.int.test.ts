import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { REFERENCE_MAP, withTenant } from '@spur/db';
import {
  channel,
  codeList,
  envelopeProfile,
  grammar,
  mapping,
  mappingVersion,
  membership,
  partner,
  partnerGroup,
  partnerGroupMember,
  route,
  routeInbound,
  routeOutbound,
  translationRule,
} from '@spur/db/schema';
import { type BundleContent, buildBundleArchive, readBundleArchive } from '@spur/domain';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import {
  type ConfigEnv,
  codes,
  headersFor,
  probes,
  type Role,
  startConfigEnv,
  T,
  U,
} from './config-env.ts';
import { gql } from './fakes.ts';

// WP-822 (CR-087, REQ-API-012, Q-964): archive, restore and where-used against Testcontainers
// Postgres (config-env.ts: migrations and seed as spur_app under RLS), the real config compiler,
// memory snapshots and mock-oauth2-server tokens.
const env = inject('env');
let ctx: ConfigEnv;
const as = headersFor(env);
const { rows, snapshotVersion, auditCount, lastAudit, stage } = probes(() => ctx);

type Tx = Parameters<Parameters<typeof withTenant>[2]>[0];
const tag = () => randomBytes(3).toString('hex').toUpperCase();
const sha = (s: string) => createHash('sha256').update(s).digest('hex');

/** One tenant's worth of related config, every kind, with fresh ids and codes. */
interface World {
  chIn: string;
  chOut: string;
  route: string;
  leg: string;
  rule: string;
  partner: string;
  ackPartner: string | null;
  group: string;
  profile: string;
  grammar: string;
  extending: string;
  mapping: string;
  draftMapping: string;
  list: string;
  listCode: string;
  messageType: string;
}

const channelRow = (id: string, tenantId: string, direction: 'in' | 'out', code: string) => ({
  id,
  tenantId,
  code,
  name: 'Channel',
  direction,
  type: 'fake',
  settings: { folder: direction },
  timezone: 'UTC',
  archive: false,
  active: true,
});

/** Seeds a world; with `ack`, another partner's acknowledgement leg is the route's outbound leg. */
async function seedWorld(tenantId = T.acme, ack = false): Promise<World> {
  const t = tag();
  const w: World = {
    chIn: randomUUID(),
    chOut: randomUUID(),
    route: randomUUID(),
    leg: randomUUID(),
    rule: randomUUID(),
    partner: randomUUID(),
    ackPartner: ack ? randomUUID() : null,
    group: randomUUID(),
    profile: randomUUID(),
    grammar: randomUUID(),
    extending: randomUUID(),
    mapping: randomUUID(),
    draftMapping: randomUUID(),
    list: randomUUID(),
    listCode: `CL-${t}`,
    messageType: `8${t}`,
  };
  await withTenant(ctx.owner.db, tenantId, async (tx: Tx) => {
    const p = (id: string, code: string, attributes: Record<string, unknown> = {}) => ({
      id,
      tenantId,
      code,
      name: `Partner ${code}`,
      isSelf: false,
      active: true,
      attributes,
    });
    await tx.insert(partner).values(p(w.partner, `P-${t}`));
    await tx.insert(partnerGroup).values({ id: w.group, tenantId, code: `G-${t}`, name: 'Group' });
    await tx
      .insert(partnerGroupMember)
      .values({ tenantId, groupId: w.group, partnerId: w.partner });
    await tx.insert(envelopeProfile).values({
      id: w.profile,
      tenantId,
      partnerId: w.partner,
      editype: 'x12',
      settings: { editype: 'x12' },
    });
    await tx
      .insert(channel)
      .values([
        channelRow(w.chIn, tenantId, 'in', `IN-${t}`),
        channelRow(w.chOut, tenantId, 'out', `OUT-${t}`),
      ]);
    await tx.insert(mapping).values([
      {
        id: w.mapping,
        tenantId,
        code: `M-${t}`,
        name: 'Mapping',
        fromEditype: 'x12',
        fromMessageType: w.messageType,
        toEditype: 'json',
        toMessageType: 'order',
      },
      {
        id: w.draftMapping,
        tenantId,
        code: `MD-${t}`,
        name: 'Draft mapping',
        fromEditype: 'json',
        fromMessageType: `ZZ${t}`,
        toEditype: 'json',
        toMessageType: 'order',
      },
    ]);
    await tx.insert(mappingVersion).values([
      {
        id: randomUUID(),
        tenantId,
        mappingId: w.mapping,
        version: 1,
        source: 'export default () => {}',
        compiledJs: 'module.exports = () => {}',
        sdkVersion: '1.0.0',
        sourceHash: sha(w.mapping),
        status: 'published',
        createdBy: U.admin,
        createdAt: new Date('2026-12-01T00:00:00Z'),
      },
      {
        id: randomUUID(),
        tenantId,
        mappingId: w.draftMapping,
        version: 1,
        source: `export default (d, ctx) => ctx.lookup('${w.listCode}', d.x)`,
        compiledJs: null,
        sdkVersion: '1.0.0',
        sourceHash: sha(w.draftMapping),
        status: 'draft',
        createdBy: U.admin,
        createdAt: new Date('2026-12-01T00:00:00Z'),
      },
    ]);
    await tx.insert(codeList).values({
      id: w.list,
      tenantId,
      code: w.listCode,
      name: 'List',
      columns: [],
      updatedAt: new Date('2026-12-01T00:00:00Z'),
    });
    // Drafts: the compiler reads published grammars only.
    const g = (id: string, messageType: string, extendsId: string | null) => ({
      id,
      tenantId,
      editype: 'json',
      messageType,
      version: 1,
      status: 'draft',
      extendsId,
      body: { title: messageType },
      checksum: sha(id),
    });
    await tx.insert(grammar).values(g(w.grammar, `ZZ${t}`, null));
    await tx.insert(grammar).values(g(w.extending, `ZY${t}`, w.grammar));
    await tx.insert(translationRule).values({
      id: w.rule,
      tenantId,
      fromEditype: 'x12',
      fromMessageType: w.messageType,
      fromPartnerId: w.partner,
      toGroupId: w.group,
      mappingId: w.mapping,
      active: true,
    });
    await tx.insert(route).values({
      id: w.route,
      tenantId,
      code: `R-${t}`,
      name: 'Route',
      mode: 'passthrough',
      active: true,
      settings: {},
    });
    await tx.insert(routeInbound).values({
      id: randomUUID(),
      tenantId,
      routeId: w.route,
      channelId: w.chIn,
      editype: 'x12',
      fixedFromPartnerId: w.partner,
      unknownPartnerPolicy: 'error',
      seq: 1,
    });
    await tx.insert(routeOutbound).values({
      id: w.leg,
      tenantId,
      routeId: w.route,
      channelId: w.chOut,
      toGroupId: w.group,
      envelopeProfileId: w.profile,
      mergePolicy: { kind: 'none' },
      seq: 1,
    });
    if (w.ackPartner !== null) {
      await tx.insert(partner).values(
        p(w.ackPartner, `PA-${t}`, {
          acknowledgement: { kind: 'x12-997', when: 'always', outboundLegId: w.leg },
        }),
      );
    }
  });
  return w;
}

const USAGE = `{ kind id code name archived }`;
const PAYLOAD = `{ kind id archivedAt errors { field code message } usages ${USAGE} }`;
const ARCHIVE = `mutation ($k: ConfigKind!, $id: ID!) { archiveConfigItem(kind: $k, id: $id) ${PAYLOAD} }`;
const RESTORE = `mutation ($k: ConfigKind!, $id: ID!) { restoreConfigItem(kind: $k, id: $id) ${PAYLOAD} }`;
const USAGES = `query ($k: ConfigKind!, $id: ID!) { usages(kind: $k, id: $id) ${USAGE} }`;

async function call(
  doc: string,
  kind: string,
  id: string,
  role: Role = 'developer',
  tenant = 'acme',
) {
  return (await gql(ctx.yoga, doc, await as(role, tenant), { k: kind, id })).body;
}
const archive = async (kind: string, id: string, role: Role = 'developer') =>
  (await call(ARCHIVE, kind, id, role)).data?.archiveConfigItem;
const restore = async (kind: string, id: string, role: Role = 'developer') =>
  (await call(RESTORE, kind, id, role)).data?.restoreConfigItem;
const usages = async (kind: string, id: string) =>
  ((await call(USAGES, kind, id)).data?.usages ?? []) as { kind: string; id: string }[];
const FLAGGED = new Set(['channel', 'route', 'translation_rule', 'partner']);
/** The stored archive state; `active` is null for the kinds without the flag. */
const archivedAtOf = async (table: string, id: string) =>
  (
    await rows(
      T.acme,
      sql`select archived_at, ${sql.raw(FLAGGED.has(table) ? 'active' : 'null')} as active from ${sql.raw(table)} where id = ${id}`,
    )
  )[0] as { archived_at: Date | null; active: boolean | null };

beforeAll(async () => {
  ctx = await startConfigEnv(env, 'spur_wp822');
  // A developer of globex too, so its refusals are tenant isolation, not the role (REQ-SEC-001).
  await withTenant(ctx.owner.db, T.globex, (tx: Tx) =>
    tx.insert(membership).values({ tenantId: T.globex, userId: U.developer, role: 'developer' }),
  );
});
afterAll(async () => {
  await ctx?.close();
});

describe('WP-822 AC1 REQ-API-012 archive is refused while an active item refers to the target', () => {
  it('WP-822 AC1 REQ-API-012 a channel on an active route leg answers IN_USE with the route, and archives once the route is archived', async () => {
    const w = await seedWorld();
    const refused = await archive('CHANNEL', w.chIn);
    expect(refused.archivedAt).toBeNull();
    expect(refused.errors).toEqual([expect.objectContaining({ code: 'IN_USE', field: ['id'] })]);
    expect(refused.usages).toEqual([
      expect.objectContaining({ kind: 'ROUTE', id: w.route, archived: false }),
    ]);
    expect((await archivedAtOf('channel', w.chIn)).archived_at).toBeNull();

    const routeDone = await archive('ROUTE', w.route);
    expect(routeDone.errors).toEqual([]);
    expect(routeDone.archivedAt).not.toBeNull();
    expect(await archivedAtOf('route', w.route)).toMatchObject({ active: false });

    const channelDone = await archive('CHANNEL', w.chIn);
    expect(channelDone.errors).toEqual([]);
    expect(channelDone.usages).toEqual([
      expect.objectContaining({ kind: 'ROUTE', id: w.route, archived: true }),
    ]);
    const stored = await archivedAtOf('channel', w.chIn);
    expect(stored.archived_at).not.toBeNull();
    expect(stored.active).toBe(false);

    // Archiving twice changes nothing.
    const again = await archive('CHANNEL', w.chIn);
    expect(again).toMatchObject({ errors: [], archivedAt: channelDone.archivedAt });
  });
});

describe('WP-822 AC2 REQ-API-012 REQ-ARC-006 an archived item leaves lists and the snapshot, and still resolves', () => {
  it('WP-822 AC2 REQ-API-012 lists leave archived items out unless includeArchived is true', async () => {
    const w = await seedWorld();
    expect((await archive('ROUTE', w.route)).errors).toEqual([]);
    expect((await archive('TRANSLATION_RULE', w.rule)).errors).toEqual([]);
    expect((await archive('CHANNEL', w.chIn)).errors).toEqual([]);
    expect((await archive('ENVELOPE_PROFILE', w.profile)).errors).toEqual([]);
    expect((await archive('PARTNER_GROUP', w.group)).errors).toEqual([]);
    expect((await archive('MAPPING', w.draftMapping)).errors).toEqual([]);
    expect((await archive('CODE_LIST', w.list)).errors).toEqual([]);
    expect((await archive('GRAMMAR', w.extending)).errors).toEqual([]);
    const lists = async (flag: boolean) =>
      gql(
        ctx.yoga,
        `query ($f: Boolean) {
          channels(includeArchived: $f) { id archivedAt }
          routes(includeArchived: $f) { id }
          translationRules(includeArchived: $f) { id }
          partnerGroups(includeArchived: $f, first: 500) { edges { node { id } } }
          partner(id: "${w.partner}") { envelopeProfiles(includeArchived: $f) { id } }
          mappings(includeArchived: $f) { id }
          codeLists(includeArchived: $f) { id }
          grammars(includeArchived: $f) { id }
        }`,
        await as('viewer'),
        { f: flag },
      );
    const ids = (body: { data: Record<string, unknown> }) => JSON.stringify(body.data);
    const hidden = await lists(false);
    expect(hidden.body.errors).toBeUndefined();
    for (const id of [
      w.route,
      w.rule,
      w.chIn,
      w.profile,
      w.group,
      w.draftMapping,
      w.list,
      w.extending,
    ]) {
      expect(ids(hidden.body)).not.toContain(id);
    }
    expect(ids(hidden.body)).toContain(w.chOut);
    const shown = await lists(true);
    for (const id of [
      w.route,
      w.rule,
      w.chIn,
      w.profile,
      w.group,
      w.draftMapping,
      w.list,
      w.extending,
    ]) {
      expect(ids(shown.body)).toContain(id);
    }
    const archived = shown.body.data.channels.find((c: { id: string }) => c.id === w.chIn);
    expect(archived.archivedAt).toMatch(/Z$/);
  });

  it('WP-822 AC2 REQ-API-012 a partner archives once nothing active refers to it and leaves the partner list', async () => {
    const w = await seedWorld();
    expect((await archive('PARTNER', w.partner)).errors[0]?.code).toBe('IN_USE');
    for (const [kind, id] of [
      ['ROUTE', w.route],
      ['TRANSLATION_RULE', w.rule],
      ['PARTNER_GROUP', w.group],
      ['ENVELOPE_PROFILE', w.profile],
    ] as const) {
      expect((await archive(kind, id)).errors).toEqual([]);
    }
    expect((await archive('PARTNER', w.partner)).errors).toEqual([]);
    const list = async (flag: boolean) =>
      JSON.stringify(
        (
          await gql(
            ctx.yoga,
            `query ($f: Boolean) { partners(includeArchived: $f, first: 500) { edges { node { id archivedAt } } } }`,
            await as('viewer'),
            { f: flag },
          )
        ).body.data,
      );
    expect(await list(false)).not.toContain(w.partner);
    expect(await list(true)).toContain(w.partner);
  });

  it('WP-822 AC2 REQ-ARC-006 the next snapshot leaves the archived item out', async () => {
    const w = await seedWorld();
    expect((await archive('ROUTE', w.route)).errors).toEqual([]);
    const before = await ctx.snapshots.current(T.acme);
    expect(before.channels.map((c) => c.id)).toContain(w.chOut);
    expect(before.routes.map((r) => r.id)).not.toContain(w.route);
    expect((await archive('CHANNEL', w.chOut)).errors).toEqual([]);
    const snapshot = await ctx.snapshots.current(T.acme);
    expect(snapshot.channels.map((c) => c.id)).not.toContain(w.chOut);
    expect(snapshot.channels.map((c) => c.id)).toContain(w.chIn);
  });

  it('WP-822 AC2 REQ-API-012 an artifact that names an archived route and channel still resolves them in artifact and trace', async () => {
    const w = await seedWorld();
    expect((await archive('ROUTE', w.route)).errors).toEqual([]);
    expect((await archive('CHANNEL', w.chIn)).errors).toEqual([]);
    const run = await ctx.tracking.createRun(T.acme, {
      id: randomUUID(),
      trigger: 'schedule',
      startedAt: new Date().toISOString(),
    });
    const file = await ctx.tracking.createArtifact(T.acme, {
      id: randomUUID(),
      kind: 'file',
      direction: 'in',
      stage: 'received',
      runId: run.id,
      routeId: w.route,
      channelId: w.chIn,
    });
    const r = await gql(
      ctx.yoga,
      `{
        artifact(id: "${file.id}") { route { id archivedAt } channel { id archivedAt } }
        trace(artifactId: "${file.id}") { nodes { id route { id } channel { id } } }
      }`,
      await as('viewer'),
    );
    expect(r.body.errors).toBeUndefined();
    expect(r.body.data.artifact.route).toMatchObject({
      id: w.route,
      archivedAt: expect.any(String),
    });
    expect(r.body.data.artifact.channel).toMatchObject({
      id: w.chIn,
      archivedAt: expect.any(String),
    });
    expect(r.body.data.trace.nodes[0]).toMatchObject({
      route: { id: w.route },
      channel: { id: w.chIn },
    });
  });
});

describe('WP-822 AC3 REQ-PRT-010 restore re-runs the uniqueness and tie checks', () => {
  it('WP-822 AC3 REQ-PRT-010 restoring a rule that would tie with an active rule answers CONFLICT and changes nothing', async () => {
    const w = await seedWorld();
    const twin = randomUUID();
    await withTenant(ctx.owner.db, T.acme, (tx: Tx) =>
      tx.insert(translationRule).values({
        id: twin,
        tenantId: T.acme,
        fromEditype: 'x12',
        fromMessageType: w.messageType,
        fromPartnerId: w.partner,
        toGroupId: w.group,
        mappingId: w.mapping,
        active: false,
        archivedAt: new Date('2026-12-01T00:00:00Z'),
      }),
    );
    const before = await snapshotVersion(T.acme);
    const r = await restore('TRANSLATION_RULE', twin);
    expect(r.errors).toEqual([expect.objectContaining({ code: 'CONFLICT', field: ['id'] })]);
    expect(r.errors[0].message).toContain(twin);
    expect(r.archivedAt).not.toBeNull();
    expect((await archivedAtOf('translation_rule', twin)).archived_at).not.toBeNull();
    expect(await snapshotVersion(T.acme)).toBe(before);
    expect(await auditCount(T.acme, 'restoreConfigItem', twin)).toBe(0);

    // Once the active rule is archived, the twin restores, inactive.
    expect((await archive('TRANSLATION_RULE', w.rule)).errors).toEqual([]);
    const ok = await restore('TRANSLATION_RULE', twin);
    expect(ok).toMatchObject({ errors: [], archivedAt: null });
    expect(await archivedAtOf('translation_rule', twin)).toMatchObject({
      archived_at: null,
      active: false,
    });
  });

  it('WP-822 AC3 REQ-API-012 restoring a channel whose code an unarchived channel took answers CONFLICT', async () => {
    const w = await seedWorld();
    expect((await archive('ROUTE', w.route)).errors).toEqual([]);
    expect((await archive('CHANNEL', w.chOut)).errors).toEqual([]);
    const { code } = (
      (await rows(T.acme, sql`select code from channel where id = ${w.chOut}`)) as {
        code: string;
      }[]
    )[0] as { code: string };
    // The archived channel's code is free again.
    const upsert = await gql(
      ctx.yoga,
      `mutation ($i: ChannelInput!) { upsertChannel(input: $i) { channel { id } errors { code } } }`,
      await as('developer'),
      { i: { code, name: 'Again', direction: 'OUT', type: 'fake', settings: { folder: 'x' } } },
    );
    expect(upsert.body.data.upsertChannel.errors).toEqual([]);
    const r = await restore('CHANNEL', w.chOut);
    expect(r.errors).toEqual([expect.objectContaining({ code: 'CONFLICT' })]);
    expect((await archivedAtOf('channel', w.chOut)).archived_at).not.toBeNull();
  });
});

describe('WP-822 AC4 REQ-API-008 REQ-ARC-006 every archive and restore is audited and publishes one snapshot', () => {
  it('WP-822 AC4 REQ-API-008 REQ-ARC-006 archive and restore each write one audit entry and one snapshot', async () => {
    const w = await seedWorld();
    expect((await archive('ROUTE', w.route)).errors).toEqual([]);
    const v0 = await snapshotVersion(T.acme);
    expect((await archive('CHANNEL', w.chIn)).errors).toEqual([]);
    expect(await snapshotVersion(T.acme)).toBe(v0 + 1);
    expect(await auditCount(T.acme, 'archiveConfigItem', w.chIn)).toBe(1);
    const archived = await lastAudit(T.acme, 'archiveConfigItem', w.chIn);
    expect(archived.before).toEqual({ archivedAt: null, active: true });
    expect(archived.after).toEqual({ archivedAt: expect.any(String), active: false });
    expect(archived.actor_id).toBe(U.developer);

    expect((await restore('CHANNEL', w.chIn)).errors).toEqual([]);
    expect(await snapshotVersion(T.acme)).toBe(v0 + 2);
    expect(await auditCount(T.acme, 'restoreConfigItem', w.chIn)).toBe(1);
    const restored = await lastAudit(T.acme, 'restoreConfigItem', w.chIn);
    expect(restored.after).toEqual({ archivedAt: null, active: false });

    // A refusal writes neither.
    const v2 = await snapshotVersion(T.acme);
    expect((await archive('PARTNER', w.partner)).errors[0]?.code).toBe('IN_USE');
    expect(await snapshotVersion(T.acme)).toBe(v2);
    expect(await auditCount(T.acme, 'archiveConfigItem', w.partner)).toBe(0);
  });

  it('WP-822 AC4 REQ-API-012 archiving a grammar archives every version of its message type, and restore brings them back', async () => {
    const w = await seedWorld();
    const v2 = randomUUID();
    await withTenant(ctx.owner.db, T.acme, async (tx: Tx) => {
      const [g] = await tx.select().from(grammar).where(sql`id = ${w.extending}`);
      await tx
        .insert(grammar)
        .values({ ...(g as typeof grammar.$inferInsert), id: v2, version: 2, extendsId: null });
    });
    expect((await archive('GRAMMAR', w.extending)).errors).toEqual([]);
    expect((await archivedAtOf('grammar', v2)).archived_at).not.toBeNull();
    expect(await auditCount(T.acme, 'archiveConfigItem', w.extending)).toBe(1);
    expect((await restore('GRAMMAR', v2)).errors).toEqual([]);
    expect((await archivedAtOf('grammar', w.extending)).archived_at).toBeNull();
  });
});

describe('WP-822 AC5 REQ-SEC-001 section 15 who may archive, and tenant isolation', () => {
  it('WP-822 AC5 section 15 Viewer and Operator get FORBIDDEN for archive and restore; Admin may', async () => {
    const w = await seedWorld();
    for (const role of ['viewer', 'operator'] as const) {
      expect(codes(await call(ARCHIVE, 'MAPPING', w.draftMapping, role))).toEqual(['FORBIDDEN']);
      expect(codes(await call(RESTORE, 'MAPPING', w.draftMapping, role))).toEqual(['FORBIDDEN']);
    }
    expect((await archivedAtOf('mapping', w.draftMapping)).archived_at).toBeNull();
    expect((await archive('CODE_LIST', w.list, 'admin')).errors[0]?.code).toBe('IN_USE');
    expect((await archive('MAPPING', w.draftMapping, 'admin')).errors).toEqual([]);
    // Where-used is a read: any member may ask.
    expect(codes(await call(USAGES, 'MAPPING', w.mapping, 'viewer'))).toBeUndefined();
  });

  it('WP-822 AC5 REQ-SEC-001 another tenant can neither see, archive, restore nor list the item', async () => {
    const w = await seedWorld();
    expect((await archive('ROUTE', w.route)).errors).toEqual([]);
    for (const doc of [ARCHIVE, RESTORE, USAGES]) {
      expect(codes(await call(doc, 'CHANNEL', w.chIn, 'developer', 'globex'))).toEqual([
        'NOT_FOUND',
      ]);
      expect(codes(await call(doc, 'ROUTE', w.route, 'developer', 'globex'))).toEqual([
        'NOT_FOUND',
      ]);
    }
    expect((await archivedAtOf('channel', w.chIn)).archived_at).toBeNull();
    const globex = await gql(
      ctx.yoga,
      `{ routes(includeArchived: true) { id archivedAt } channels(includeArchived: true) { id }
         partners(includeArchived: true, first: 500) { edges { node { id } } }
         partnerGroups(includeArchived: true, first: 500) { edges { node { id } } } }`,
      await as('developer', 'globex'),
    );
    expect(globex.body.errors).toBeUndefined();
    const text = JSON.stringify(globex.body.data);
    for (const id of [w.route, w.chIn, w.partner, w.group]) expect(text).not.toContain(id);
  });
});

describe('WP-822 AC6 Q-964 bundles leave archived items out and restore a named one', () => {
  it('WP-822 AC6 Q-964 an export after archiving leaves the item out; an import naming it restores it with a diff line', async () => {
    const w = await seedWorld();
    expect((await archive('ROUTE', w.route)).errors).toEqual([]);
    expect((await archive('CHANNEL', w.chIn)).errors).toEqual([]);
    const { code } = (
      (await rows(T.acme, sql`select code from channel where id = ${w.chIn}`)) as { code: string }[]
    )[0] as { code: string };

    const exported = await gql(
      ctx.yoga,
      `mutation { exportConfig(scope: { all: true }) { bundle { id } errors { code message } } }`,
      await as('admin'),
    );
    expect(exported.body.data.exportConfig.errors).toEqual([]);
    const { blob_key } = (
      (await rows(
        T.acme,
        sql`select blob_key from config_bundle where id = ${exported.body.data.exportConfig.bundle.id}`,
      )) as { blob_key: string }[]
    )[0] as { blob_key: string };
    const chunks: Buffer[] = [];
    for await (const c of await ctx.blobs.get(blob_key)) chunks.push(Buffer.from(c as Uint8Array));
    const read = readBundleArchive(new Uint8Array(Buffer.concat(chunks)));
    if (!read.ok) throw new Error(read.message);
    const exportedCodes = (read.content.channels as { code: string }[]).map((c) => c.code);
    expect(exportedCodes).not.toContain(code);
    expect((read.content.routes as { code: string }[]).map((r) => r.code)).not.toContain(
      `R-${code.slice(3)}`,
    );

    const bundle = buildBundleArchive(
      {
        partners: [],
        partnerGroups: [],
        envelopeProfiles: [],
        channels: [
          {
            code,
            name: 'Back again',
            direction: 'in',
            type: 'fake',
            settings: { folder: 'in' },
            scheduleCron: null,
            timezone: 'UTC',
            filenameTemplate: null,
            archive: false,
            active: false,
          },
        ],
        routes: [],
        rules: [],
        grammars: [],
        mappings: [],
        codeLists: [],
      } as unknown as BundleContent,
      {
        bundleId: randomUUID(),
        sourceTenant: 'source',
        sourceEnv: 'test',
        exportedAt: new Date().toISOString(),
        scope: 'selected',
      },
    ).bytes;
    const key = await stage(T.acme, 'config_bundle', bundle);
    const preview = await gql(
      ctx.yoga,
      `mutation ($k: String!) { previewConfigImport(uploadKey: $k) { diffHash changes { entityType code action before after } } }`,
      await as('admin'),
      { k: key },
    );
    expect(preview.body.errors).toBeUndefined();
    const { diffHash, changes } = preview.body.data.previewConfigImport;
    expect(changes).toEqual([
      expect.objectContaining({ code, action: 'UPDATE', before: { code, archived: true } }),
    ]);
    const apply = await gql(
      ctx.yoga,
      `mutation ($k: String!, $h: String!) { applyConfigImport(uploadKey: $k, expectedDiffHash: $h) { run { status } errors { code message } } }`,
      await as('admin'),
      { k: key, h: diffHash },
    );
    expect(apply.body.data.applyConfigImport).toMatchObject({ errors: [], run: { status: 'OK' } });
    const stored = (await rows(
      T.acme,
      sql`select id, archived_at, name from channel where code = ${code}`,
    )) as {
      id: string;
      archived_at: Date | null;
      name: string;
    }[];
    expect(stored).toEqual([{ id: w.chIn, archived_at: null, name: 'Back again' }]);
  });
});

describe('WP-822 AC7 REQ-API-012 usages follows the reference map for every kind', () => {
  it('WP-822 AC7 REQ-API-012 usages lists exactly the referrers of each kind (table-driven over REFERENCE_MAP)', async () => {
    const w = await seedWorld(T.acme, true);
    const expected: Record<keyof typeof REFERENCE_MAP, [string, string][]> = {
      CHANNEL: [['ROUTE', w.route]],
      ROUTE: [['PARTNER', w.ackPartner as string]],
      TRANSLATION_RULE: [],
      PARTNER: [
        ['ROUTE', w.route],
        ['TRANSLATION_RULE', w.rule],
        ['PARTNER_GROUP', w.group],
        ['ENVELOPE_PROFILE', w.profile],
      ],
      PARTNER_GROUP: [
        ['ROUTE', w.route],
        ['TRANSLATION_RULE', w.rule],
      ],
      ENVELOPE_PROFILE: [['ROUTE', w.route]],
      GRAMMAR: [
        ['GRAMMAR', w.extending],
        ['MAPPING', w.draftMapping],
      ],
      MAPPING: [['TRANSLATION_RULE', w.rule]],
      CODE_LIST: [['MAPPING', w.draftMapping]],
    };
    const target: Record<keyof typeof REFERENCE_MAP, string> = {
      CHANNEL: w.chIn,
      ROUTE: w.route,
      TRANSLATION_RULE: w.rule,
      PARTNER: w.partner,
      PARTNER_GROUP: w.group,
      ENVELOPE_PROFILE: w.profile,
      GRAMMAR: w.grammar,
      MAPPING: w.mapping,
      CODE_LIST: w.list,
    };
    for (const [kind, referrers] of Object.entries(REFERENCE_MAP)) {
      const found = (await usages(kind, target[kind as keyof typeof target])).map((u) => [
        u.kind,
        u.id,
      ]);
      const want = expected[kind as keyof typeof expected];
      expect(found, kind).toEqual(want);
      // Every referring kind the map names for this kind shows up in the fixture.
      expect(new Set(want.map(([k]) => k)), kind).toEqual(new Set(referrers.map((r) => r.kind)));
    }
    // The outbound channel is used too; a code list named in no source is used by nothing.
    expect((await usages('CHANNEL', w.chOut)).map((u) => u.id)).toEqual([w.route]);
  });
});
