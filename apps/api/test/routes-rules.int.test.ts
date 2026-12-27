import { createHash, randomUUID } from 'node:crypto';
import { SEED_IDS, withTenant } from '@spur/db';
import {
  channel,
  envelopeProfile,
  mapping,
  mappingVersion,
  route,
  translationRule,
} from '@spur/db/schema';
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

// WP-502b: routes and translation rules against Testcontainers Postgres (WP-005 migrations and
// seed, as spur_app under RLS), the real config compiler, memory snapshots and
// mock-oauth2-server tokens.
const env = inject('env');
let ctx: ConfigEnv;
const as = headersFor(env);
const { rows, snapshotVersion, auditCount, lastAudit, stage } = probes(() => ctx);

const P = SEED_IDS.partners.acme;
const A = {
  channelIn: randomUUID(),
  channelOut: randomUUID(),
  profile: randomUUID(),
  mapping: randomUUID(),
  published: randomUUID(),
  draft: randomUUID(),
  unpublished: randomUUID(),
  other: randomUUID(),
  otherPublished: randomUUID(),
};
/** Rows of tenant B (globex), which tenant A (acme) must never reach. */
const B = {
  partner: SEED_IDS.partners.globex.retailco,
  group: SEED_IDS.groups.globex,
  channel: randomUUID(),
  mapping: randomUUID(),
  published: randomUUID(),
  route: randomUUID(),
  rule: randomUUID(),
};

async function seedMappings(
  tx: Parameters<Parameters<typeof withTenant>[2]>[0],
  tenantId: string,
  list: { id: string; versions: { id: string; status: 'published' | 'draft' }[] }[],
) {
  for (const m of list) {
    await tx.insert(mapping).values({
      id: m.id,
      tenantId,
      code: `M-${m.id}`,
      name: 'Mapping',
      fromEditype: 'x12',
      fromMessageType: '850',
      toEditype: 'json',
      toMessageType: 'order',
    });
    for (const [i, v] of m.versions.entries()) {
      await tx.insert(mappingVersion).values({
        id: v.id,
        tenantId,
        mappingId: m.id,
        version: i + 1,
        source: 'export default () => {}',
        compiledJs: v.status === 'published' ? 'module.exports = () => {}' : null,
        sdkVersion: '1.0.0',
        sourceHash: createHash('sha256').update(v.id).digest('hex'),
        status: v.status,
        createdBy: U.admin,
        createdAt: new Date('2026-12-01T00:00:00Z'),
      });
    }
  }
}

const fakeChannel = (id: string, tenantId: string, direction: 'in' | 'out') => ({
  id,
  tenantId,
  code: `C-${id}`,
  name: 'Channel',
  direction,
  type: 'fake',
  settings: { folder: direction },
  timezone: 'UTC',
  archive: false,
  active: true,
});

beforeAll(async () => {
  ctx = await startConfigEnv(env, 'spur_wp502b');
  await withTenant(ctx.owner.db, T.acme, async (tx) => {
    await tx
      .insert(channel)
      .values([fakeChannel(A.channelIn, T.acme, 'in'), fakeChannel(A.channelOut, T.acme, 'out')]);
    await tx.insert(envelopeProfile).values({
      id: A.profile,
      tenantId: T.acme,
      partnerId: P.retailco,
      editype: 'x12',
      settings: { editype: 'x12' },
    });
    await seedMappings(tx, T.acme, [
      {
        id: A.mapping,
        versions: [
          { id: A.published, status: 'published' },
          { id: A.draft, status: 'draft' },
        ],
      },
      { id: A.unpublished, versions: [{ id: randomUUID(), status: 'draft' }] },
      { id: A.other, versions: [{ id: A.otherPublished, status: 'published' }] },
    ]);
  });
  await withTenant(ctx.owner.db, T.globex, async (tx) => {
    await tx.insert(channel).values(fakeChannel(B.channel, T.globex, 'out'));
    await seedMappings(tx, T.globex, [
      { id: B.mapping, versions: [{ id: B.published, status: 'published' }] },
    ]);
    await tx.insert(route).values({
      id: B.route,
      tenantId: T.globex,
      code: 'GLOBEX-ROUTE',
      name: 'Globex',
      mode: 'passthrough',
      active: true,
      settings: {},
    });
    await tx.insert(translationRule).values({
      id: B.rule,
      tenantId: T.globex,
      fromEditype: 'x12',
      fromMessageType: 'GLOBEX',
      alt: '',
      fromPartnerId: B.partner,
      mappingId: B.mapping,
      priority: 0,
      active: true,
    });
  });
});
afterAll(async () => {
  await ctx?.close();
});

interface UserError {
  field: string[];
  code: string;
  message: string;
}
type Saved = Record<string, unknown> & { id: string };

const query = async (document: string, variables = {}, role: Role = 'viewer') => {
  const r = await gql(ctx.yoga, document, await as(role), variables);
  expect(r.body.errors).toBeUndefined();
  return r.body.data;
};

const ROUTE_FIELDS = `id code name mode active settings
  inbound { channel { id } editype messageType fixedFromPartner { id } fixedToPartner { id } unknownPartnerPolicy seq }
  outbound { channel { id } editype messageType toPartner { id } toGroup { id } testIndicator envelopeProfile { id } mergePolicy seq }`;
const RULE_FIELDS = `id fromEditype fromMessageType alt fromPartner { id } fromGroup { id } toPartner { id }
  toGroup { id } mapping { id } pinnedVersion { id } priority active`;

async function upsertRoute(input: Record<string, unknown>, role: Role = 'developer') {
  const r = await gql(
    ctx.yoga,
    `mutation ($input: RouteInput!) { upsertRoute(input: $input) { route { ${ROUTE_FIELDS} } errors { field code message } } }`,
    await as(role),
    { input },
  );
  return r.body;
}
async function upsertRule(input: Record<string, unknown>, role: Role = 'developer') {
  const r = await gql(
    ctx.yoga,
    `mutation ($input: TranslationRuleInput!) { upsertTranslationRule(input: $input) { translationRule { ${RULE_FIELDS} } errors { field code message } } }`,
    await as(role),
    { input },
  );
  return r.body;
}
async function upsertGroup(input: Record<string, unknown>) {
  const r = await gql(
    ctx.yoga,
    `mutation ($input: PartnerGroupInput!) { upsertPartnerGroup(input: $input) { partnerGroup { id } errors { field code message } } }`,
    await as('developer'),
    { input },
  );
  expect(r.body.errors).toBeUndefined();
  return r.body.data.upsertPartnerGroup as {
    partnerGroup: { id: string } | null;
    errors: UserError[];
  };
}
async function upsertPartner(input: Record<string, unknown>) {
  const r = await gql(
    ctx.yoga,
    `mutation ($input: PartnerInput!) { upsertPartner(input: $input) { partner { id active } errors { field code message } } }`,
    await as('developer'),
    { input },
  );
  expect(r.body.errors).toBeUndefined();
  return r.body.data.upsertPartner as {
    partner: { id: string; active: boolean } | null;
    errors: UserError[];
  };
}

const routeOk = async (input: Record<string, unknown>) => {
  const body = await upsertRoute(input);
  expect(body.errors).toBeUndefined();
  expect(body.data.upsertRoute.errors).toEqual([]);
  return body.data.upsertRoute.route as Saved;
};
const ruleOk = async (input: Record<string, unknown>) => {
  const body = await upsertRule(input);
  expect(body.errors).toBeUndefined();
  expect(body.data.upsertTranslationRule.errors).toEqual([]);
  return body.data.upsertTranslationRule.translationRule as Saved;
};
const newPartner = async (over = {}) => {
  const r = await upsertPartner({ code: `P-${randomUUID()}`, name: 'Partner', ...over });
  expect(r.errors).toEqual([]);
  return (r.partner as { id: string }).id;
};
const newGroup = async (memberIds: string[]) => {
  const r = await upsertGroup({ code: `G-${randomUUID()}`, name: 'Group', memberIds });
  expect(r.errors).toEqual([]);
  return (r.partnerGroup as { id: string }).id;
};

const auditRows = async () =>
  Number((await rows(T.acme, sql`select count(*) as n from audit_event`))[0]?.n);
/** The tenant's snapshot version and audit row count, which a refused change leaves alone. */
const marks = async () => [await snapshotVersion(T.acme), await auditRows()];

const routeInput = (over: Record<string, unknown> = {}) => ({
  code: `R-${randomUUID()}`,
  name: 'Route',
  mode: 'TRANSLATE',
  inbound: [],
  outbound: [],
  ...over,
});
const ruleInput = (over: Record<string, unknown> = {}) => ({
  fromEditype: 'X12',
  fromMessageType: `MSG-${randomUUID()}`,
  mappingId: A.mapping,
  ...over,
});

const routesNow = async () => (await query(`{ routes { ${ROUTE_FIELDS} } }`)).routes as Saved[];
const rulesNow = async (filter = {}) =>
  (
    await query(`query ($f: RuleFilter) { translationRules(filter: $f) { ${RULE_FIELDS} } }`, {
      f: filter,
    })
  ).translationRules as Saved[];
const inSnapshot = async (list: 'routes' | 'translationRules', id: string) => {
  const config = await ctx.snapshots.current(T.acme);
  return (config[list] as { id: string }[]).find((e) => e.id === id);
};

describe('AC1 AC2 AC3 AC5 routes', () => {
  const first = {
    name: 'First',
    mode: 'TRANSLATE',
    active: true,
    settings: {},
    inbound: [
      {
        channelId: A.channelIn,
        editype: null,
        messageType: null,
        fixedFromPartnerId: P.retailco,
        fixedToPartnerId: null,
        unknownPartnerPolicy: 'ERROR',
        seq: 0,
      },
    ],
    outbound: [
      {
        channelId: A.channelOut,
        editype: 'X12',
        messageType: '850',
        toPartnerId: P.retailco,
        toGroupId: null,
        testIndicator: true,
        envelopeProfileId: A.profile,
        mergePolicy: { kind: 'none' },
        seq: 0,
      },
    ],
  };
  const second = {
    name: 'Second',
    mode: 'PASSTHROUGH',
    active: false,
    settings: {},
    inbound: [
      {
        channelId: A.channelIn,
        editype: 'EDIFACT',
        messageType: 'ORDERS',
        fixedFromPartnerId: null,
        fixedToPartnerId: P.self,
        unknownPartnerPolicy: 'ACCEPT',
        seq: 1,
      },
    ],
    outbound: [
      {
        channelId: A.channelOut,
        editype: null,
        messageType: null,
        toPartnerId: null,
        toGroupId: SEED_IDS.groups.acme,
        testIndicator: false,
        envelopeProfileId: null,
        mergePolicy: { kind: 'window', windowSeconds: 60 },
        seq: 0,
      },
      {
        channelId: A.channelOut,
        editype: 'JSON',
        messageType: 'order',
        toPartnerId: P.bigbox,
        toGroupId: null,
        testIndicator: null,
        envelopeProfileId: null,
        mergePolicy: { kind: 'per-run' },
        seq: 1,
      },
    ],
  };
  /** The input as `routes` returns it. */
  const shape = (input: typeof first | typeof second) => ({
    name: input.name,
    mode: input.mode,
    active: input.active,
    settings: input.settings,
    inbound: input.inbound.map((l) => ({
      channel: { id: l.channelId },
      editype: l.editype,
      messageType: l.messageType,
      fixedFromPartner: l.fixedFromPartnerId && { id: l.fixedFromPartnerId },
      fixedToPartner: l.fixedToPartnerId && { id: l.fixedToPartnerId },
      unknownPartnerPolicy: l.unknownPartnerPolicy,
      seq: l.seq,
    })),
    outbound: input.outbound.map((l) => ({
      channel: { id: l.channelId },
      editype: l.editype,
      messageType: l.messageType,
      toPartner: l.toPartnerId && { id: l.toPartnerId },
      toGroup: l.toGroupId && { id: l.toGroupId },
      testIndicator: l.testIndicator,
      envelopeProfile: l.envelopeProfileId && { id: l.envelopeProfileId },
      mergePolicy: l.mergePolicy,
      seq: l.seq,
    })),
  });

  it('AC1 AC2 AC3 create, read back, update and read back, with one audit and snapshot each', async () => {
    const v0 = await snapshotVersion(T.acme);
    const created = await routeOk({ code: 'CRUD-R', ...first });
    const expected1 = { id: created.id, code: 'CRUD-R', ...shape(first) };
    expect(created).toEqual(expected1);
    expect((await routesNow()).find((r) => r.id === created.id)).toEqual(expected1);
    expect(await snapshotVersion(T.acme)).toBe(v0 + 1);
    expect(await inSnapshot('routes', created.id)).toMatchObject({
      code: 'CRUD-R',
      mode: 'translate',
    });
    expect(await auditCount(T.acme, 'upsertRoute', created.id)).toBe(1);
    const audit1 = await lastAudit(T.acme, 'upsertRoute', created.id);
    expect(audit1.before).toBeNull();
    expect(audit1.after).toMatchObject({ code: 'CRUD-R', name: 'First', mode: 'translate' });
    expect(audit1.actor_id).toBe(U.developer);
    const typed = await rows(
      T.acme,
      sql`select entity_type from audit_event where action = 'upsertRoute' and entity_id = ${created.id}`,
    );
    expect(typed).toEqual([{ entity_type: 'route' }]);

    const updated = await routeOk({ id: created.id, code: 'CRUD-R2', ...second });
    const expected2 = { id: created.id, code: 'CRUD-R2', ...shape(second) };
    expect(updated).toEqual(expected2);
    expect((await routesNow()).find((r) => r.id === created.id)).toEqual(expected2);
    expect(await snapshotVersion(T.acme)).toBe(v0 + 2);
    // An inactive route is left out of the snapshot (section 8).
    expect(await inSnapshot('routes', created.id)).toBeUndefined();
    expect(await auditCount(T.acme, 'upsertRoute', created.id)).toBe(2);
    const audit2 = await lastAudit(T.acme, 'upsertRoute', created.id);
    expect(audit2.before).toMatchObject({ code: 'CRUD-R', name: 'First' });
    expect(audit2.after).toMatchObject({ code: 'CRUD-R2', name: 'Second', active: false });
  });

  it('AC5 Q-027 an outbound testIndicator of true, false or null is stored as T, P or null', async () => {
    const leg = (testIndicator: boolean | null, seq: number) => ({
      channelId: A.channelOut,
      testIndicator,
      mergePolicy: { kind: 'none' },
      seq,
    });
    const saved = await routeOk(
      routeInput({ outbound: [leg(true, 0), leg(false, 1), leg(null, 2)] }),
    );
    expect((saved.outbound as { testIndicator: unknown }[]).map((l) => l.testIndicator)).toEqual([
      true,
      false,
      null,
    ]);
    const stored = await rows(
      T.acme,
      sql`select test_indicator from route_outbound where route_id = ${saved.id} order by seq`,
    );
    expect(stored).toEqual([
      { test_indicator: 'T' },
      { test_indicator: 'P' },
      { test_indicator: null },
    ]);
    const snap = (await inSnapshot('routes', saved.id)) as unknown as {
      outbound: { testIndicator?: boolean }[];
    };
    expect(snap.outbound.map((l) => l.testIndicator)).toEqual([true, false, undefined]);
  });

  it('SPEC-Q-268 a route saved without active or settings keeps the stored values', async () => {
    const made = await routeOk(routeInput({ active: false }));
    const again = await routeOk(routeInput({ id: made.id, code: made.code }));
    expect(again.active).toBe(false);
  });
});

describe('AC1 AC2 AC3 translation rules', () => {
  it('AC1 AC2 AC3 create, read back, update and read back, with one audit and snapshot each', async () => {
    const group = await newGroup([P.bigbox]);
    const v0 = await snapshotVersion(T.acme);
    const input1 = {
      fromEditype: 'X12',
      fromMessageType: 'CRUD-850',
      alt: 'v1',
      fromPartnerId: P.retailco,
      toGroupId: group,
      mappingId: A.mapping,
      pinnedVersionId: A.published,
      priority: 4,
      active: true,
    };
    const created = await ruleOk(input1);
    const expected1 = {
      id: created.id,
      fromEditype: 'X12',
      fromMessageType: 'CRUD-850',
      alt: 'v1',
      fromPartner: { id: P.retailco },
      fromGroup: null,
      toPartner: null,
      toGroup: { id: group },
      mapping: { id: A.mapping },
      pinnedVersion: { id: A.published },
      priority: 4,
      active: true,
    };
    expect(created).toEqual(expected1);
    expect(await rulesNow({ fromMessageType: 'CRUD-850' })).toEqual([expected1]);
    expect(await snapshotVersion(T.acme)).toBe(v0 + 1);
    expect(await inSnapshot('translationRules', created.id)).toMatchObject({
      fromMessageType: 'CRUD-850',
      mappingVersionId: A.published,
      priority: 4,
    });
    expect(await auditCount(T.acme, 'upsertTranslationRule', created.id)).toBe(1);
    const audit1 = await lastAudit(T.acme, 'upsertTranslationRule', created.id);
    expect(audit1.before).toBeNull();
    expect(audit1.after).toMatchObject({ fromMessageType: 'CRUD-850', priority: 4 });
    expect(
      await rows(T.acme, sql`select entity_type from audit_event where entity_id = ${created.id}`),
    ).toEqual([{ entity_type: 'translation_rule' }]);

    const input2 = {
      id: created.id,
      fromEditype: 'EDIFACT',
      fromMessageType: 'CRUD-ORDERS',
      alt: '',
      fromPartnerId: null,
      fromGroupId: group,
      toPartnerId: P.self,
      toGroupId: null,
      mappingId: A.mapping,
      pinnedVersionId: null,
      priority: 9,
      active: true,
    };
    const updated = await ruleOk(input2);
    const expected2 = {
      ...expected1,
      fromEditype: 'EDIFACT',
      fromMessageType: 'CRUD-ORDERS',
      alt: '',
      fromPartner: null,
      fromGroup: { id: group },
      toPartner: { id: P.self },
      toGroup: null,
      pinnedVersion: null,
      priority: 9,
    };
    expect(updated).toEqual(expected2);
    expect(await rulesNow({ fromMessageType: 'CRUD-ORDERS' })).toEqual([expected2]);
    expect(await snapshotVersion(T.acme)).toBe(v0 + 2);
    expect(await inSnapshot('translationRules', created.id)).toMatchObject({
      fromEditype: 'edifact',
      priority: 9,
      mappingVersionId: A.published,
    });
    const audit2 = await lastAudit(T.acme, 'upsertTranslationRule', created.id);
    expect(audit2.before).toMatchObject({ fromMessageType: 'CRUD-850', priority: 4 });
    expect(audit2.after).toMatchObject({ fromMessageType: 'CRUD-ORDERS', priority: 9 });

    // SPEC-Q-268: left-out fields keep their values.
    const kept = await ruleOk({
      id: created.id,
      fromEditype: 'EDIFACT',
      fromMessageType: 'CRUD-ORDERS',
      mappingId: A.mapping,
    });
    expect(kept).toEqual(expected2);
  });
});

describe('AC3 AC4 AC6 refusals', () => {
  async function refusedRoute(input: Record<string, unknown>) {
    const before = await marks();
    const body = await upsertRoute(input);
    expect(body.errors).toBeUndefined();
    expect(body.data.upsertRoute.route).toBeNull();
    expect(await marks()).toEqual(before);
    return (body.data.upsertRoute.errors as UserError[]).map(({ field, code }) => ({
      field,
      code,
    }));
  }
  async function refusedRule(input: Record<string, unknown>) {
    const before = await marks();
    const body = await upsertRule(input);
    expect(body.errors).toBeUndefined();
    expect(body.data.upsertTranslationRule.translationRule).toBeNull();
    expect(await marks()).toEqual(before);
    return body.data.upsertTranslationRule.errors as UserError[];
  }
  const fields = (errors: UserError[]) => errors.map(({ field, code }) => ({ field, code }));

  it('AC4 an empty code, a duplicate code and unknown ids are UserErrors with field paths', async () => {
    expect(await refusedRoute(routeInput({ code: ' ' }))).toEqual([
      { field: ['input', 'code'], code: 'CONFIG_INVALID' },
    ]);
    const taken = await routeOk(routeInput());
    expect(await refusedRoute(routeInput({ code: taken.code }))).toEqual([
      { field: ['input', 'code'], code: 'CONFLICT' },
    ]);
    const nobody = randomUUID();
    expect(
      await refusedRoute(
        routeInput({
          inbound: [{ channelId: nobody, unknownPartnerPolicy: 'ERROR', seq: 0 }],
          outbound: [
            {
              channelId: A.channelOut,
              toPartnerId: nobody,
              envelopeProfileId: nobody,
              mergePolicy: { kind: 'none' },
              seq: 0,
            },
          ],
        }),
      ),
    ).toEqual([
      { field: ['input', 'inbound', '0', 'channelId'], code: 'NOT_FOUND' },
      { field: ['input', 'outbound', '0', 'toPartnerId'], code: 'NOT_FOUND' },
      { field: ['input', 'outbound', '0', 'envelopeProfileId'], code: 'NOT_FOUND' },
    ]);
    expect(await refusedRoute(routeInput({ id: nobody }))).toEqual([
      { field: ['input', 'id'], code: 'NOT_FOUND' },
    ]);
    expect(fields(await refusedRule(ruleInput({ fromMessageType: ' ' })))).toEqual([
      { field: ['input', 'fromMessageType'], code: 'CONFIG_INVALID' },
    ]);
    expect(fields(await refusedRule(ruleInput({ mappingId: nobody, toGroupId: nobody })))).toEqual([
      { field: ['input', 'toGroupId'], code: 'NOT_FOUND' },
      { field: ['input', 'mappingId'], code: 'NOT_FOUND' },
    ]);
  });

  it('AC6 Q-027 an active rule that pins a draft, another mapping or has no published version is refused', async () => {
    expect(fields(await refusedRule(ruleInput({ pinnedVersionId: A.draft })))).toEqual([
      { field: ['input', 'pinnedVersionId'], code: 'CONFIG_INVALID' },
    ]);
    expect(fields(await refusedRule(ruleInput({ pinnedVersionId: A.otherPublished })))).toEqual([
      { field: ['input', 'pinnedVersionId'], code: 'CONFIG_INVALID' },
    ]);
    expect(fields(await refusedRule(ruleInput({ mappingId: A.unpublished })))).toEqual([
      { field: ['input', 'mappingId'], code: 'CONFIG_INVALID' },
    ]);
    // Inactive, it may wait for the mapping's first publish.
    await ruleOk(ruleInput({ mappingId: A.unpublished, active: false }));
  });

  it('AC7 REQ-PRT-010 a rule that ties with an active rule is AMBIGUOUS_TRANSLATION', async () => {
    const group1 = await newGroup([P.retailco]);
    const group2 = await newGroup([P.retailco, P.bigbox]);
    const msg = `TIE-${randomUUID()}`;
    const existing = await ruleOk(ruleInput({ fromMessageType: msg, fromGroupId: group1 }));
    const errors = await refusedRule(ruleInput({ fromMessageType: msg, fromGroupId: group2 }));
    expect(fields(errors)).toEqual([
      { field: ['input', 'priority'], code: 'AMBIGUOUS_TRANSLATION' },
    ]);
    expect(errors[0]?.message).toContain(existing.id);
    expect(errors[0]?.message).toContain(P.retailco);
    // Another priority breaks the tie.
    await ruleOk(ruleInput({ fromMessageType: msg, fromGroupId: group2, priority: 1 }));
  });
});

describe('AC7a AC7b ties that rule saves alone would miss (Q-262)', () => {
  const tieOf = (errors: UserError[], field: string[], ...ruleIds: string[]) => {
    expect(errors.map((e) => ({ field: e.field, code: e.code }))).toEqual([
      { field, code: 'AMBIGUOUS_TRANSLATION' },
    ]);
    for (const id of ruleIds) expect(errors[0]?.message).toContain(id);
  };

  it('AC7a adding a partner to a second group is refused and nothing is saved', async () => {
    const [pa, pb] = [await newPartner(), await newPartner()];
    const g1 = await newGroup([pa]);
    const g2 = await newGroup([pb]);
    const msg = `GROUPS-${randomUUID()}`;
    const r1 = await ruleOk(ruleInput({ fromMessageType: msg, fromGroupId: g1 }));
    const r2 = await ruleOk(ruleInput({ fromMessageType: msg, fromGroupId: g2 }));
    const before = await marks();
    const result = await upsertGroup({
      id: g2,
      code: `G-${randomUUID()}`,
      name: 'G',
      memberIds: [pb, pa],
    });
    expect(result.partnerGroup).toBeNull();
    tieOf(result.errors, ['input', 'memberIds'], r1.id, r2.id);
    expect(await marks()).toEqual(before);
    const members = await rows(
      T.acme,
      sql`select partner_id from partner_group_member where group_id = ${g2}`,
    );
    expect(members).toEqual([{ partner_id: pb }]);
  });

  it('AC7a reactivating a partner that is in both groups is refused and nothing is saved', async () => {
    const pr = await newPartner();
    await upsertPartner({ id: pr, code: `P-${randomUUID()}`, name: 'Partner', active: false });
    const g1 = await newGroup([pr]);
    const g2 = await newGroup([pr]);
    const msg = `REACT-${randomUUID()}`;
    const r1 = await ruleOk(ruleInput({ fromMessageType: msg, fromGroupId: g1 }));
    const r2 = await ruleOk(ruleInput({ fromMessageType: msg, fromGroupId: g2 }));
    const before = await marks();
    const result = await upsertPartner({
      id: pr,
      code: `P-${randomUUID()}`,
      name: 'P',
      active: true,
    });
    expect(result.partner).toBeNull();
    tieOf(result.errors, ['input', 'active'], r1.id, r2.id);
    expect(await marks()).toEqual(before);
    expect(await rows(T.acme, sql`select active from partner where id = ${pr}`)).toEqual([
      { active: false },
    ]);
  });

  it('AC7a WP-720 importing a bundle that would make two rules tie is refused at preview and ends the apply run error', async () => {
    const [pc, pd] = [await newPartner(), await newPartner()];
    const g5 = await newGroup([pc]);
    const g6Code = `G-${randomUUID()}`;
    const g6 = (await upsertGroup({ code: g6Code, name: 'G6', memberIds: [pd] })).partnerGroup?.id;
    const msg = `BUNDLE-${randomUUID()}`;
    const r5 = await ruleOk(ruleInput({ fromMessageType: msg, fromGroupId: g5 }));
    const r6 = await ruleOk(ruleInput({ fromMessageType: msg, fromGroupId: g6 }));
    // A bundle of rule r6 alone, active; partner groups travel only with `all` (SPEC-Q-215).
    const exported = await gql(
      ctx.yoga,
      `mutation ($scope: ConfigScopeInput!) { exportConfig(scope: $scope) { bundle { id } errors { code } } }`,
      await as('admin'),
      { scope: { ruleIds: [r6.id] } },
    );
    const bundleId = exported.body.data.exportConfig.bundle.id as string;
    const chunks: Buffer[] = [];
    for await (const chunk of await ctx.blobs.get(`t/${T.acme}/bundles/${bundleId}.zip`)) {
      chunks.push(Buffer.from(chunk as Uint8Array));
    }
    const key = await stage(T.acme, 'config_bundle', new Uint8Array(Buffer.concat(chunks)));
    await ruleOk(ruleInput({ id: r6.id, fromMessageType: msg, fromGroupId: g6, active: false }));
    const PREVIEW = `mutation ($k: String!) { previewConfigImport(uploadKey: $k) { diffHash changes { code action } } }`;
    const preview = await gql(ctx.yoga, PREVIEW, await as('admin'), { k: key });
    expect(preview.body.errors).toBeUndefined();
    const diffHash = preview.body.data.previewConfigImport.diffHash as string;
    // With r6 inactive the groups may share a partner; the import would reactivate r6.
    expect(
      (await upsertGroup({ id: g6, code: g6Code, name: 'G6', memberIds: [pd, pc] })).errors,
    ).toEqual([]);

    const before = await marks();
    const refused = await gql(ctx.yoga, PREVIEW, await as('admin'), { k: key });
    expect(codes(refused.body)).toEqual(['BAD_USER_INPUT']);
    expect(refused.body.errors[0].extensions.reason).toBe('AMBIGUOUS_TRANSLATION');
    expect(refused.body.errors[0].message).toContain(r5.id);
    expect(refused.body.errors[0].message).toContain(r6.id);
    const applied = await gql(
      ctx.yoga,
      `mutation ($k: String!, $h: String!) { applyConfigImport(uploadKey: $k, expectedDiffHash: $h) { run { id status } errors { field code message } } }`,
      await as('admin'),
      { k: key, h: diffHash },
    );
    expect(applied.body.errors).toBeUndefined();
    // WP-720: the tie is found by the import after the answer; its run ends ERROR with the
    // reason and code audited on the run (SPEC-Q-898), and nothing else changes.
    const run = applied.body.data.applyConfigImport.run as { id: string; status: string };
    expect(run.status).toBe('ERROR');
    expect(applied.body.data.applyConfigImport.errors).toEqual([]);
    const failure = await lastAudit(T.acme, 'applyConfigImport', run.id);
    expect(failure.after).toMatchObject({ status: 'error', code: 'AMBIGUOUS_TRANSLATION' });
    expect(failure.after.reason).toContain(r5.id);
    expect(failure.after.reason).toContain(r6.id);
    expect(await marks()).toEqual([before[0], (before[1] as number) + 1]);
    expect(
      await rows(T.acme, sql`select active from translation_rule where id = ${r6.id}`),
    ).toEqual([{ active: false }]);
  });

  it('AC7b two saves at once that tie only together end with one saved and one refused', async () => {
    const group = await newGroup([P.retailco]);
    const input = ruleInput({ fromMessageType: `RACE-${randomUUID()}`, fromGroupId: group });
    const before = await marks();
    const results = await Promise.all([upsertRule(input), upsertRule(input)]);
    const payloads = results.map((r) => r.data.upsertTranslationRule);
    const saved = payloads.filter((p) => p.translationRule !== null);
    const refused = payloads.filter((p) => p.translationRule === null);
    expect(saved).toHaveLength(1);
    expect(refused).toHaveLength(1);
    expect(refused[0].errors.map((e: UserError) => e.code)).toEqual(['AMBIGUOUS_TRANSLATION']);
    expect(await marks()).toEqual([(before[0] as number) + 1, (before[1] as number) + 1]);
    expect(await rulesNow({ fromMessageType: input.fromMessageType })).toHaveLength(1);
  });
});

describe('AC8 resolveTranslation', () => {
  const RESOLVE = `query ($input: ResolveTranslationInput!) {
    resolveTranslation(input: $input) { rule { id } score candidates { rule { id } score } errorCode }
  }`;
  const resolve = async (input: Record<string, unknown>) =>
    (await query(RESOLVE, { input })).resolveTranslation;

  it('REQ-PRT-011 scores sender 8, receiver 4, sender group 2, receiver group 1, then priority', async () => {
    const [sender, receiver, other] = [await newPartner(), await newPartner(), await newPartner()];
    const senders = await newGroup([sender, other]);
    const receivers = await newGroup([receiver]);
    const msg = `SCORE-${randomUUID()}`;
    const rule = async (over: Record<string, unknown>) =>
      (await ruleOk(ruleInput({ fromMessageType: msg, ...over }))).id;
    const any = await rule({});
    const bySender = await rule({ fromPartnerId: sender });
    const byReceiver = await rule({ toPartnerId: receiver });
    const bySenderGroup = await rule({ fromGroupId: senders });
    const byReceiverGroup = await rule({ toGroupId: receivers });

    expect(
      await resolve({
        fromEditype: 'X12',
        fromMessageType: msg,
        fromPartnerId: sender,
        toPartnerId: receiver,
      }),
    ).toEqual({
      rule: { id: bySender },
      score: 8,
      candidates: [
        { rule: { id: bySender }, score: 8 },
        { rule: { id: byReceiver }, score: 4 },
        { rule: { id: bySenderGroup }, score: 2 },
        { rule: { id: byReceiverGroup }, score: 1 },
        { rule: { id: any }, score: 0 },
      ],
      errorCode: null,
    });
    expect(
      await resolve({ fromEditype: 'X12', fromMessageType: msg, toPartnerId: receiver }),
    ).toMatchObject({
      rule: { id: byReceiver },
      score: 4,
    });
    expect(
      await resolve({ fromEditype: 'X12', fromMessageType: msg, fromPartnerId: other }),
    ).toEqual({
      rule: { id: bySenderGroup },
      score: 2,
      candidates: [
        { rule: { id: bySenderGroup }, score: 2 },
        { rule: { id: any }, score: 0 },
      ],
      errorCode: null,
    });

    // Priority breaks a tie on score.
    const prio = `PRIO-${randomUUID()}`;
    const both = await newGroup([sender]);
    const low = (await ruleOk(ruleInput({ fromMessageType: prio, fromGroupId: senders }))).id;
    const high = (
      await ruleOk(ruleInput({ fromMessageType: prio, fromGroupId: both, priority: 7 }))
    ).id;
    expect(
      await resolve({ fromEditype: 'X12', fromMessageType: prio, fromPartnerId: sender }),
    ).toEqual({
      rule: { id: high },
      score: 2,
      candidates: [
        { rule: { id: high }, score: 2 },
        { rule: { id: low }, score: 2 },
      ],
      errorCode: null,
    });
  });

  it('REQ-PRT-011 no matching candidate is NO_TRANSLATION', async () => {
    expect(await resolve({ fromEditype: 'X12', fromMessageType: `NONE-${randomUUID()}` })).toEqual({
      rule: null,
      score: null,
      candidates: [],
      errorCode: 'NO_TRANSLATION',
    });
  });
});

describe('AC9 REQ-SEC-001 REQ-DB-001 tenant isolation', () => {
  it('tenant A cannot read, update or reference a route or rule row of tenant B', async () => {
    expect((await routesNow()).map((r) => r.id)).not.toContain(B.route);
    expect((await rulesNow()).map((r) => r.id)).not.toContain(B.rule);
    expect(await rulesNow({ partnerId: B.partner })).toEqual([]);
    expect(await rulesNow({ mappingId: B.mapping })).toEqual([]);
    const resolved = await query(
      `query { resolveTranslation(input: { fromEditype: X12, fromMessageType: "GLOBEX", fromPartnerId: "${B.partner}" }) { rule { id } errorCode } }`,
    );
    expect(resolved.resolveTranslation).toEqual({ rule: null, errorCode: 'NO_TRANSLATION' });

    const before = await marks();
    const route = (await upsertRoute(routeInput({ id: B.route, code: 'GLOBEX-ROUTE' }))).data
      .upsertRoute;
    expect(route.errors.map((e: UserError) => [e.field.join('.'), e.code])).toEqual([
      ['input.id', 'NOT_FOUND'],
    ]);
    const refs = (
      await upsertRoute(
        routeInput({
          outbound: [
            { channelId: B.channel, toGroupId: B.group, mergePolicy: { kind: 'none' }, seq: 0 },
          ],
        }),
      )
    ).data.upsertRoute;
    expect(refs.errors.map((e: UserError) => [e.field.join('.'), e.code])).toEqual([
      ['input.outbound.0.channelId', 'NOT_FOUND'],
      ['input.outbound.0.toGroupId', 'NOT_FOUND'],
    ]);
    const rule = (await upsertRule(ruleInput({ id: B.rule }))).data.upsertTranslationRule;
    expect(rule.errors.map((e: UserError) => [e.field.join('.'), e.code])).toEqual([
      ['input.id', 'NOT_FOUND'],
    ]);
    const ruleRefs = (
      await upsertRule(
        ruleInput({
          fromPartnerId: B.partner,
          toGroupId: B.group,
          mappingId: B.mapping,
          pinnedVersionId: B.published,
        }),
      )
    ).data.upsertTranslationRule;
    expect(ruleRefs.errors.map((e: UserError) => [e.field.join('.'), e.code])).toEqual([
      ['input.fromPartnerId', 'NOT_FOUND'],
      ['input.toGroupId', 'NOT_FOUND'],
      ['input.mappingId', 'NOT_FOUND'],
      ['input.pinnedVersionId', 'NOT_FOUND'],
    ]);
    expect(await marks()).toEqual(before);
    const globex = await rows(
      T.globex,
      sql`select (select code from route where id = ${B.route}) as route,
                 (select from_message_type from translation_rule where id = ${B.rule}) as rule`,
    );
    expect(globex).toEqual([{ route: 'GLOBEX-ROUTE', rule: 'GLOBEX' }]);
  });
});

describe('AC10 section 15 role matrix', () => {
  it.each(['operator', 'viewer'] as const)(
    '%s gets FORBIDDEN on every mutation here',
    async (role) => {
      const before = await marks();
      expect(codes(await upsertRoute(routeInput(), role))).toEqual(['FORBIDDEN']);
      expect(codes(await upsertRule(ruleInput(), role))).toEqual(['FORBIDDEN']);
      expect(await marks()).toEqual(before);
    },
  );

  it('viewers can run every query here', async () => {
    const r = await gql(
      ctx.yoga,
      `{ routes { id } translationRules { id }
         resolveTranslation(input: { fromEditype: X12, fromMessageType: "850" }) { errorCode } }`,
      await as('viewer'),
    );
    expect(r.body.errors).toBeUndefined();
    expect(r.body.data.routes.length).toBeGreaterThan(0);
    expect(r.body.data.translationRules.length).toBeGreaterThan(0);
  });
});
