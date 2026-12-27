import { randomUUID } from 'node:crypto';
import { SystemClock } from '@spur/adapters-local';
import { createChannelStateStore } from '@spur/channels';
import { SEED_IDS, withTenant } from '@spur/db';
import {
  channel,
  envelopeProfile,
  partner,
  partnerGroup,
  route,
  routeOutbound,
} from '@spur/db/schema';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, inject, it, vi } from 'vitest';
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

// WP-502 part 1 (partners, groups, envelope profiles and channels) against Testcontainers
// Postgres (WP-005 migrations and seed, as spur_app under RLS), memory snapshots, the memory
// secret store, the WP-401 test adapter (type `fake`) and mock-oauth2-server tokens.
const env = inject('env');
let ctx: ConfigEnv;
const as = headersFor(env);
const { rows, snapshotVersion, auditCount, lastAudit } = probes(() => ctx);

const P = SEED_IDS.partners.acme;
/** Rows of tenant B (globex), which tenant A (acme) must never reach. */
const B = {
  partner: SEED_IDS.partners.globex.retailco,
  group: SEED_IDS.groups.globex,
  profile: randomUUID(),
  channel: randomUUID(),
};

beforeAll(async () => {
  ctx = await startConfigEnv(env, 'spur_wp502');
  await withTenant(ctx.owner.db, T.globex, async (tx) => {
    await tx.insert(envelopeProfile).values({
      id: B.profile,
      tenantId: T.globex,
      partnerId: B.partner,
      editype: 'x12',
      settings: { editype: 'x12' },
    });
    await tx.insert(channel).values({
      id: B.channel,
      tenantId: T.globex,
      code: 'GLOBEX-ONLY',
      name: 'Globex only',
      direction: 'out',
      type: 'fake',
      settings: { folder: 'out' },
      timezone: 'UTC',
      archive: false,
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
/** An entity as AC1 to AC4 drive it: its mutation, fields and how to read it back. */
interface Entity {
  mutation: string;
  key: string;
  input: string;
  fields: string;
  table: string;
  read(id: string): Promise<unknown>;
  /** The entity in the current snapshot. */
  snapshot(id: string): Promise<unknown>;
}

const query = async (document: string, variables = {}, role: Role = 'viewer') => {
  const r = await gql(ctx.yoga, document, await as(role), variables);
  expect(r.body.errors).toBeUndefined();
  return r.body.data;
};
const inSnapshot = (list: 'partners' | 'partnerGroups' | 'envelopeProfiles' | 'channels') =>
  async function find(id: string) {
    const config = await ctx.snapshots.current(T.acme);
    return (config[list] as { id: string }[]).find((e) => e.id === id);
  };

const PARTNER_FIELDS =
  'id code name isSelf active ackSlaMinutes attributes identifiers { standard qualifier value }';
const GROUP_FIELDS = 'id code name members { id }';
const PROFILE_FIELDS = 'id partner { id } editype settings';
const CHANNEL_FIELDS =
  'id code name direction type settings hasSecret scheduleCron timezone filenameTemplate archive active lastSuccessAt';

const E = {
  partner: {
    mutation: 'upsertPartner',
    key: 'partner',
    input: 'PartnerInput',
    fields: PARTNER_FIELDS,
    table: 'partner',
    read: async (id) =>
      (await query(`query ($id: ID!) { partner(id: $id) { ${PARTNER_FIELDS} } }`, { id })).partner,
    snapshot: inSnapshot('partners'),
  },
  group: {
    mutation: 'upsertPartnerGroup',
    key: 'partnerGroup',
    input: 'PartnerGroupInput',
    fields: GROUP_FIELDS,
    table: 'partner_group',
    read: async (id) =>
      (
        await query(`{ partnerGroups(first: 200) { edges { node { ${GROUP_FIELDS} } } } }`)
      ).partnerGroups.edges.find((e: { node: { id: string } }) => e.node.id === id)?.node,
    snapshot: inSnapshot('partnerGroups'),
  },
  profile: {
    mutation: 'upsertEnvelopeProfile',
    key: 'envelopeProfile',
    input: 'EnvelopeProfileInput',
    fields: PROFILE_FIELDS,
    table: 'envelope_profile',
    read: async (id) =>
      (
        await query(
          `query ($id: ID!) { partner(id: $id) { envelopeProfiles { ${PROFILE_FIELDS} } } }`,
          { id: P.retailco },
        )
      ).partner.envelopeProfiles.find((p: { id: string }) => p.id === id),
    snapshot: inSnapshot('envelopeProfiles'),
  },
  channel: {
    mutation: 'upsertChannel',
    key: 'channel',
    input: 'ChannelInput',
    fields: CHANNEL_FIELDS,
    table: 'channel',
    read: async (id) =>
      (await query(`{ channels { ${CHANNEL_FIELDS} } }`)).channels.find(
        (c: { id: string }) => c.id === id,
      ),
    snapshot: inSnapshot('channels'),
  },
} satisfies Record<string, Entity>;

async function save(entity: Entity, input: Record<string, unknown>, role: Role = 'developer') {
  const r = await gql(
    ctx.yoga,
    `mutation ($input: ${entity.input}!) {
      result: ${entity.mutation}(input: $input) { value: ${entity.key} { ${entity.fields} } errors { field code message } }
    }`,
    await as(role),
    { input },
  );
  expect(r.body.errors).toBeUndefined();
  return r.body.data.result as {
    value: (Record<string, unknown> & { id: string }) | null;
    errors: UserError[];
  };
}
async function saved(entity: Entity, input: Record<string, unknown>) {
  const { value, errors } = await save(entity, input);
  expect(errors).toEqual([]);
  if (value === null) throw new Error('nothing saved');
  return value;
}
const auditRows = async () =>
  Number((await rows(T.acme, sql`select count(*) as n from audit_event`))[0]?.n);
/** Runs a change that must be refused: nothing is audited or published. */
async function refused(entity: Entity, input: Record<string, unknown>) {
  const before = [await snapshotVersion(T.acme), await auditRows()];
  const { value, errors } = await save(entity, input);
  expect(value).toBeNull();
  expect([await snapshotVersion(T.acme), await auditRows()]).toEqual(before);
  return errors.map(({ field, code }) => ({ field, code }));
}

const partnerInput = (over = {}) => ({
  code: `P-${randomUUID()}`,
  name: 'Partner',
  ...over,
});
const channelInput = (over = {}) => ({
  code: `C-${randomUUID()}`,
  name: 'Channel',
  direction: 'OUT',
  type: 'fake',
  settings: { folder: 'out' },
  ...over,
});

const CRUD: [string, Entity, Record<string, unknown>, Record<string, unknown>, object, object][] = [
  [
    'partner',
    E.partner,
    {
      code: 'CRUD-P',
      name: 'First',
      isSelf: false,
      active: true,
      ackSlaMinutes: 90,
      attributes: { duplicateControlNumberPolicy: 'warn' },
      identifiers: [{ standard: 'edifact', qualifier: '14', value: '111' }],
    },
    {
      code: 'CRUD-P2',
      name: 'Second',
      isSelf: true,
      active: true,
      ackSlaMinutes: 30,
      attributes: {},
      identifiers: [
        { standard: 'edifact', qualifier: '14', value: '222' },
        { standard: 'x12', qualifier: 'ZZ', value: '333' },
      ],
    },
    {},
    {},
  ],
  [
    'partner group',
    E.group,
    { code: 'CRUD-G', name: 'First', memberIds: [P.bigbox] },
    { code: 'CRUD-G2', name: 'Second', memberIds: [P.self, P.retailco] },
    { code: 'CRUD-G', name: 'First', members: [{ id: P.bigbox }] },
    { code: 'CRUD-G2', name: 'Second', members: [{ id: P.self }, { id: P.retailco }] },
  ],
  [
    'envelope profile',
    E.profile,
    { partnerId: P.retailco, editype: 'X12', settings: { editype: 'x12' } },
    {
      partnerId: P.retailco,
      editype: 'EDIFACT',
      settings: { editype: 'edifact', syntaxIdentifier: 'UNOC' },
    },
    { partner: { id: P.retailco }, editype: 'X12', settings: { editype: 'x12' } },
    {
      partner: { id: P.retailco },
      editype: 'EDIFACT',
      settings: { editype: 'edifact', syntaxIdentifier: 'UNOC' },
    },
  ],
  [
    'channel',
    E.channel,
    {
      code: 'CRUD-C',
      name: 'First',
      direction: 'OUT',
      type: 'fake',
      settings: { folder: 'out' },
      scheduleCron: null,
      timezone: 'Europe/Berlin',
      filenameTemplate: '{partner}-{controlRef}.edi',
      archive: true,
      active: true,
    },
    {
      code: 'CRUD-C2',
      name: 'Second',
      direction: 'OUT',
      type: 'fake',
      settings: { folder: 'other' },
      scheduleCron: '*/5 * * * *',
      timezone: 'UTC',
      filenameTemplate: null,
      archive: false,
      active: true,
    },
    { hasSecret: false, lastSuccessAt: null },
    {},
  ],
];

describe('AC1 AC2 AC3 create, update and read back', () => {
  it.each(CRUD)(
    'REQ-API-008 REQ-ARC-006 %s: same values read back, one audit row and one snapshot per change',
    async (_, entity, create, update, created, updated) => {
      const plain = ({ memberIds: _m, partnerId: _p, ...rest }: Record<string, unknown>) => rest;
      let version = await snapshotVersion(T.acme);

      const first = await saved(entity, create);
      expect(first).toMatchObject({ ...plain(create), ...created });
      expect(await entity.read(first.id)).toEqual(first);
      expect(await snapshotVersion(T.acme)).toBe(++version);
      expect((await ctx.snapshots.current(T.acme)).version).toBe(version);
      expect(await entity.snapshot(first.id)).toBeDefined();
      expect(await auditCount(T.acme, entity.mutation, first.id)).toBe(1);
      const createAudit = await lastAudit(T.acme, entity.mutation, first.id);
      expect(createAudit.before).toBeNull();
      expect(createAudit.actor_id).toBe(U.developer);

      const second = await saved(entity, { id: first.id, ...update });
      expect(second.id).toBe(first.id);
      expect(second).toMatchObject({ ...plain(update), ...updated });
      expect(await entity.read(first.id)).toEqual(second);
      expect(await snapshotVersion(T.acme)).toBe(++version);
      if (update.code !== undefined) {
        expect(await entity.snapshot(first.id)).toMatchObject({ code: update.code });
      } else {
        expect(await entity.snapshot(first.id)).toMatchObject({ settings: update.settings });
      }
      expect(await auditCount(T.acme, entity.mutation, first.id)).toBe(2);
      const updateAudit = await lastAudit(T.acme, entity.mutation, first.id);
      expect(updateAudit.before).toEqual(createAudit.after);
      expect(updateAudit.after).not.toEqual(createAudit.after);
      const [event] = await rows(
        T.acme,
        sql`select distinct entity_type from audit_event where entity_id = ${first.id}`,
      );
      expect(event?.entity_type).toBe(entity.table);
    },
  );

  it('REQ-API-004 SPEC-Q-268 WP-317 AC4 fields left out keep their value, null clears, defaults are stored', async () => {
    const made = await saved(
      E.partner,
      partnerInput({ identifiers: [{ standard: 'x12', qualifier: 'ZZ', value: 'KEEP' }] }),
    );
    expect(made).toMatchObject({ ackSlaMinutes: null, isSelf: false, active: true });
    const { id, code } = made;
    await saved(E.partner, { id, code, name: 'N', ackSlaMinutes: 5, active: false });
    const kept = await saved(E.partner, { id, code, name: 'M' });
    expect(kept).toMatchObject({ ackSlaMinutes: 5, active: false, identifiers: made.identifiers });
    // Deactivated, so it left the snapshot (Q-074).
    expect(await E.partner.snapshot(id)).toBeUndefined();
    expect(
      await saved(E.partner, { id, code, name: 'M', ackSlaMinutes: null, identifiers: [] }),
    ).toMatchObject({ ackSlaMinutes: null, identifiers: [] });
    for (const ackSlaMinutes of [0, -5]) {
      expect(await refused(E.partner, { id, code, name: 'M', ackSlaMinutes })).toEqual([
        { field: ['input', 'ackSlaMinutes'], code: 'CONFIG_INVALID' },
      ]);
    }

    const c = await saved(
      E.channel,
      channelInput({ scheduleCron: '0 * * * *', timezone: 'Europe/Paris' }),
    );
    const base = channelInput({ id: c.id, code: c.code });
    expect(await saved(E.channel, base)).toMatchObject({
      scheduleCron: '0 * * * *',
      timezone: 'Europe/Paris',
    });
    expect(await saved(E.channel, { ...base, scheduleCron: null, timezone: null })).toMatchObject({
      scheduleCron: null,
      timezone: 'UTC',
    });
  });

  it('REQ-API-008 Q-074 deletePartner refuses while referenced, then deletes, audits and publishes', async () => {
    const DELETE =
      'mutation ($id: ID!) { deletePartner(id: $id) { deletedId errors { field code message } } }';
    const del = async (id: string) => gql(ctx.yoga, DELETE, await as('developer'), { id });
    const { id } = await saved(
      E.partner,
      partnerInput({ identifiers: [{ standard: 'x12', qualifier: '01', value: 'DEL' }] }),
    );
    const group = await saved(E.group, { code: 'DEL-G', name: 'G', memberIds: [id] });
    const profile = await saved(E.profile, {
      partnerId: id,
      editype: 'X12',
      settings: { editype: 'x12' },
    });
    const out = await saved(E.channel, channelInput());
    const routeId = randomUUID();
    await withTenant(ctx.owner.db, T.acme, async (tx) => {
      await tx.insert(route).values({
        id: routeId,
        tenantId: T.acme,
        code: 'DEL-R',
        name: 'R',
        mode: 'passthrough',
        active: false,
        settings: {},
      });
      await tx.insert(routeOutbound).values({
        id: randomUUID(),
        tenantId: T.acme,
        routeId,
        channelId: out.id,
        toPartnerId: id,
        mergePolicy: { kind: 'none' },
        seq: 0,
      });
    });
    const version = await snapshotVersion(T.acme);
    const refusedDelete = (await del(id)).body.data.deletePartner;
    expect(refusedDelete).toEqual({
      deletedId: null,
      errors: [
        {
          field: ['id'],
          code: 'CONFLICT',
          message: 'The partner is still used by routes, groups, envelope profiles',
        },
      ],
    });
    expect(await snapshotVersion(T.acme)).toBe(version);
    expect(await auditCount(T.acme, 'deletePartner', id)).toBe(0);

    await withTenant(ctx.owner.db, T.acme, (tx) =>
      tx.execute(sql`delete from route_outbound where route_id = ${routeId}`),
    );
    await saved(E.group, { id: group.id, code: 'DEL-G', name: 'G', memberIds: [] });
    await saved(E.profile, {
      id: profile.id,
      partnerId: null,
      editype: 'X12',
      settings: { editype: 'x12' },
    });
    expect((await del(id)).body.data.deletePartner).toEqual({ deletedId: id, errors: [] });
    expect(await E.partner.read(id)).toBeNull();
    expect(await snapshotVersion(T.acme)).toBe(version + 3);
    const audit = await lastAudit(T.acme, 'deletePartner', id);
    expect(audit).toMatchObject({ before: { name: 'Partner' }, after: null });
    expect(codes((await del(id)).body)).toEqual(['NOT_FOUND']);
  });

  it('REQ-ARC-006 Q-075 a failed publish is a GraphQL error, logged with the tenant', async () => {
    const publish = vi
      .spyOn(ctx.snapshots, 'publish')
      .mockRejectedValueOnce(new Error('store down: internal detail'));
    const { body } = await gql(
      ctx.yoga,
      'mutation ($input: PartnerInput!) { upsertPartner(input: $input) { partner { id } } }',
      await as('developer'),
      { input: partnerInput() },
    );
    publish.mockRestore();
    expect(codes(body)).toEqual(['INTERNAL']);
    expect(JSON.stringify(body)).not.toContain('internal detail');
    expect(JSON.stringify(ctx.logger.lines)).toMatch(
      new RegExp(`config snapshot publish failed.*${T.acme}`),
    );
  });

  it('REQ-DB-001 concurrent creates with one code save once', async () => {
    const input = channelInput();
    const results = await Promise.all([save(E.channel, input), save(E.channel, input)]);
    expect(results.filter((r) => r.value !== null)).toHaveLength(1);
    expect(results.flatMap((r) => r.errors.map((e) => e.code))).toEqual(['CONFLICT']);
  });
});

describe('AC4 REQ-API-004 REQ-DB-004 invalid input returns user errors', () => {
  const missing = randomUUID();
  it.each<[string, Entity, () => Record<string, unknown>, UserErrorAt[]]>([
    ['empty partner code', E.partner, () => partnerInput({ code: ' ' }), [at('code')]],
    ['duplicate partner code', E.partner, () => partnerInput({ code: 'SELF' }), [dup('code')]],
    [
      'identifier of another partner',
      E.partner,
      () =>
        partnerInput({
          identifiers: [
            { standard: 'x12', qualifier: 'ZZ', value: 'free' },
            { standard: 'x12', qualifier: 'ZZ', value: 'acme-bigbox' },
          ],
        }),
      [dup('identifiers', '1')],
    ],
    [
      'identifier given twice',
      E.partner,
      () =>
        partnerInput({ identifiers: Array(2).fill({ standard: 'a', qualifier: 'b', value: 'c' }) }),
      [at('identifiers', '1')],
    ],
    ['unknown partner id', E.partner, () => partnerInput({ id: missing }), [none('id')]],
    [
      'duplicate group code',
      E.group,
      () => ({ code: 'TRADING', name: 'x', memberIds: [] }),
      [dup('code')],
    ],
    [
      'unknown group member',
      E.group,
      () => ({ code: 'NEW-G', name: 'x', memberIds: [P.self, missing] }),
      [none('memberIds', '1')],
    ],
    [
      'unknown profile partner',
      E.profile,
      () => ({ partnerId: missing, editype: 'X12', settings: { editype: 'x12' } }),
      [none('partnerId')],
    ],
    [
      'profile settings of another editype',
      E.profile,
      () => ({ editype: 'EDIFACT', settings: { editype: 'x12' } }),
      [at('settings', 'editype')],
    ],
    ['empty channel code', E.channel, () => channelInput({ code: '' }), [at('code')]],
    ['unknown channel type', E.channel, () => channelInput({ type: 'pigeon' }), [at('type')]],
    [
      'type without this direction',
      E.channel,
      () => channelInput({ type: 'imap' }),
      [at('direction')],
    ],
    [
      'settings failing the type schema',
      E.channel,
      () => channelInput({ settings: { folder: 7 } }),
      [at('settings', 'folder')],
    ],
    [
      'a secret in the settings',
      E.channel,
      () => channelInput({ settings: { folder: 'out', password: 'x' } }),
      [at('settings', 'password')],
    ],
    [
      'unknown time zone',
      E.channel,
      () => channelInput({ timezone: 'Mars/Base' }),
      [at('timezone')],
    ],
    [
      'filename template',
      E.channel,
      () => channelInput({ filenameTemplate: '{nope}' }),
      [at('filenameTemplate')],
    ],
  ])('REQ-API-004 %s', async (_, entity, input, expected) => {
    expect(await refused(entity, input())).toEqual(expected);
  });

  it('REQ-API-004 duplicate channel code', async () => {
    const { code } = await saved(E.channel, channelInput());
    expect(await refused(E.channel, channelInput({ code }))).toEqual([dup('code')]);
  });
});

interface UserErrorAt {
  field: string[];
  code: string;
}
function at(...path: string[]): UserErrorAt {
  return { field: ['input', ...path], code: 'CONFIG_INVALID' };
}
function dup(...path: string[]): UserErrorAt {
  return { field: ['input', ...path], code: 'CONFLICT' };
}
function none(...path: string[]): UserErrorAt {
  return { field: ['input', ...path], code: 'NOT_FOUND' };
}

const SET_SECRET = `mutation ($id: ID!, $secret: JSON!) {
  setChannelSecret(channelId: $id, secret: $secret) { channel { id hasSecret settings } errors { field code message } }
}`;
const TEST = 'mutation ($id: ID!) { testChannel(id: $id) { ok latencyMs errorCode message } }';

describe('AC9 AC10 channel secrets and connection test', () => {
  it('REQ-CH-004 REQ-SEC-003 setChannelSecret stores the value only in the SecretStore', async () => {
    const { id } = await saved(E.channel, channelInput());
    const version = await snapshotVersion(T.acme);
    const value = `value-${randomUUID()}`;
    const set = await gql(ctx.yoga, SET_SECRET, await as('admin'), {
      id,
      secret: { password: value },
    });
    expect(set.body.data.setChannelSecret).toMatchObject({
      channel: { id, hasSecret: true },
      errors: [],
    });
    const [row] = await rows(T.acme, sql`select secret_ref from channel where id = ${id}`);
    const ref = row?.secret_ref as string;
    expect(await ctx.secrets.get(ref)).toEqual({ password: value });
    expect(await snapshotVersion(T.acme)).toBe(version + 1);
    const config = await ctx.snapshots.current(T.acme);
    expect(config.channels.find((c) => c.id === id)?.secretRef).toBe(ref);
    expect(await auditCount(T.acme, 'setChannelSecret', id)).toBe(1);
    // A later edit of the channel keeps its secret.
    expect(await saved(E.channel, channelInput({ id }))).toMatchObject({ hasSecret: true });

    const events = await rows(T.acme, sql`select * from audit_event where entity_id = ${id}`);
    const channels = await query(`{ channels { ${CHANNEL_FIELDS} } }`);
    for (const seen of [set.body, events, config, channels, ctx.logger.lines]) {
      expect(JSON.stringify(seen)).not.toContain(value);
    }
  });

  it('REQ-CH-004 a secret that does not fit the type is refused by field name only', async () => {
    const { id } = await saved(E.channel, channelInput());
    const before = [await snapshotVersion(T.acme), await auditRows()];
    const { body } = await gql(ctx.yoga, SET_SECRET, await as('admin'), {
      id,
      secret: { pin: 'do-not-echo' },
    });
    expect(body.data.setChannelSecret.errors.map((e: UserError) => [e.code, ...e.field])).toEqual([
      ['CONFIG_INVALID', 'secret', 'pin'],
      ['CONFIG_INVALID', 'secret', 'password'],
    ]);
    expect(JSON.stringify(body)).not.toContain('do-not-echo');
    expect([await snapshotVersion(T.acme), await auditRows()]).toEqual(before);
    expect(await E.channel.read(id)).toMatchObject({ hasSecret: false });
  });

  it('REQ-CH-005 testChannel reports success with latency, and CHANNEL_AUTH for a bad password', async () => {
    const { id } = await saved(E.channel, channelInput());
    const run = async () =>
      (await gql(ctx.yoga, TEST, await as('developer'), { id })).body.data.testChannel;
    expect(await run()).toMatchObject({ ok: false, errorCode: 'CONFIG_INVALID' });
    const set = async (password: string) =>
      gql(ctx.yoga, SET_SECRET, await as('admin'), { id, secret: { password } });
    await set('wrong-password');
    const failed = await run();
    expect(failed).toMatchObject({ ok: false, errorCode: 'CHANNEL_AUTH' });
    expect(JSON.stringify(failed)).not.toContain('wrong-password');
    await set(ctx.remote.password);
    expect(await run()).toEqual({
      ok: true,
      latencyMs: expect.any(Number),
      errorCode: null,
      message: null,
    });
  });
});

describe('AC11 REQ-SEC-001 REQ-DB-001 tenant A never reaches tenant B', () => {
  it('REQ-SEC-001 queries hide the rows of tenant B', async () => {
    const data = await query(
      `query ($p: ID!, $g: ID) {
        partner(id: $p) { id }
        inGroup: partners(filter: { groupId: $g }) { edges { node { id } } }
        partners(first: 200) { edges { node { id } } }
        partnerGroups(first: 200) { edges { node { id members { id } } } }
        channels { id }
      }`,
      { p: B.partner, g: B.group },
    );
    expect(data.partner).toBeNull();
    expect(data.inGroup.edges).toEqual([]);
    const text = JSON.stringify(data);
    for (const id of [...Object.values(B), ...Object.values(SEED_IDS.partners.globex)]) {
      expect(text).not.toContain(id);
    }
  });

  it('REQ-SEC-001 updates and references of tenant B are refused and change nothing', async () => {
    const x12 = { editype: 'X12', settings: { editype: 'x12' } };
    expect(await refused(E.partner, partnerInput({ id: B.partner }))).toEqual([none('id')]);
    const g = { code: 'X-G', name: 'x' };
    expect(await refused(E.group, { ...g, id: B.group, memberIds: [] })).toEqual([none('id')]);
    expect(await refused(E.group, { ...g, memberIds: [B.partner] })).toEqual([
      none('memberIds', '0'),
    ]);
    expect(await refused(E.profile, { ...x12, id: B.profile })).toEqual([none('id')]);
    expect(await refused(E.profile, { ...x12, partnerId: B.partner })).toEqual([none('partnerId')]);
    expect(await refused(E.channel, channelInput({ id: B.channel }))).toEqual([none('id')]);

    const calls: [string, Record<string, unknown>][] = [
      ['mutation ($id: ID!) { deletePartner(id: $id) { deletedId } }', { id: B.partner }],
      [SET_SECRET, { id: B.channel, secret: { password: 'x' } }],
      [TEST, { id: B.channel }],
    ];
    for (const [document, variables] of calls) {
      const { body } = await gql(ctx.yoga, document, await as('admin'), variables);
      expect(codes(body)).toEqual(['NOT_FOUND']);
      expect(JSON.stringify(body)).not.toContain('GLOBEX');
    }
    const [row] = await rows(
      T.globex,
      sql`select (select count(*) from partner) as partners, (select secret_ref from channel where id = ${B.channel}) as ref`,
    );
    expect(row).toEqual({ partners: '3', ref: null });
  });
});

describe('WP-608g channel health fields (CR-065 decision point 2)', () => {
  it('WP-608g AC5 REQ-CH-011 REQ-SEC-001 channels returns consecutiveFailures and lastErrorCode of the caller tenant only', async () => {
    const created = await saved(E.channel, channelInput({ code: 'HEALTH-608G' }));
    const read = 'query { channels { id consecutiveFailures lastErrorCode lastSuccessAt } }';
    const health = async () => {
      const data = (await query(read)) as { channels: { id: string }[] };
      return { data, mine: data.channels.find((c) => c.id === created.id) };
    };
    // No health entry: 0 and null.
    let { data, mine } = await health();
    expect(mine).toEqual({
      id: created.id,
      consecutiveFailures: 0,
      lastErrorCode: null,
      lastSuccessAt: null,
    });
    // An entry of tenant B under the same channel id is not tenant A's (REQ-SEC-001).
    const clock = new SystemClock();
    await createChannelStateStore(ctx.tracking, clock, T.globex).recordPollFailure(
      created.id,
      'GLOBEX_ONLY',
    );
    ({ mine } = await health());
    expect(mine).toMatchObject({ consecutiveFailures: 0, lastErrorCode: null });
    const state = createChannelStateStore(ctx.tracking, clock, T.acme);
    await state.recordPollFailure(created.id, 'CHANNEL_UNREACHABLE');
    await state.recordPollFailure(created.id, 'CHANNEL_AUTH');
    ({ data, mine } = await health());
    expect(mine).toEqual({
      id: created.id,
      consecutiveFailures: 2,
      lastErrorCode: 'CHANNEL_AUTH',
      lastSuccessAt: null,
    });
    // Tenant B's own channel is not listed to A, with or without health.
    expect(JSON.stringify(data)).not.toContain(B.channel);
  });
});

describe('AC12 REQ-API-002 connections', () => {
  const PAGE = (field: string) => `query ($first: Int, $after: String, $search: String) {
    page: ${field}(first: $first, after: $after, filter: { search: $search }) {
      edges { cursor node { code } } pageInfo { hasNextPage hasPreviousPage endCursor }
    }
  }`;
  beforeAll(async () => {
    const n = (i: number) => String(i).padStart(3, '0');
    await withTenant(ctx.owner.db, T.acme, async (tx) => {
      const list = Array.from({ length: 205 }, (_, i) => ({
        id: randomUUID(),
        tenantId: T.acme,
        code: `page_${n(i)}`,
        name: i === 7 ? 'Lucky 100% partner' : `Paged ${n(i)}`,
      }));
      await tx.insert(partner).values(
        list.map((p) => ({
          ...p,
          isSelf: false,
          active: true,
          ackSlaMinutes: 60,
          attributes: {},
        })),
      );
      await tx.insert(partnerGroup).values(list.map((g) => ({ ...g, id: randomUUID() })));
    });
  });

  it.each(['partners', 'partnerGroups'])(
    'REQ-API-002 %s pages by code: default 50, maximum 200, opaque cursors',
    async (field) => {
      const page = async (variables: object) => (await query(PAGE(field), variables)).page;
      const search = 'page_';
      expect((await page({ search })).edges).toHaveLength(50);
      const most = await page({ search, first: 500 });
      expect(most.edges).toHaveLength(200);
      expect(most.pageInfo).toMatchObject({ hasNextPage: true, hasPreviousPage: false });
      const rest = await page({ search, first: 200, after: most.pageInfo.endCursor });
      expect(rest.pageInfo).toMatchObject({ hasNextPage: false, hasPreviousPage: true });
      const all = [...most.edges, ...rest.edges].map(
        (e: { node: { code: string } }) => e.node.code,
      );
      expect(all).toEqual([...new Set(all)].sort());
      expect(all).toHaveLength(205);
      expect(most.edges[3].cursor).not.toContain('page');
      // The search is literal: `%` and `_` are not wildcards.
      const lucky = await page({ search: '100% PART' });
      expect(lucky.edges.map((e: { node: object }) => e.node)).toEqual([{ code: 'page_007' }]);
    },
  );

  it('REQ-API-002 partners filters by active, isSelf and group', async () => {
    const list = async (filter: string) =>
      (
        await query(`{ partners(first: 200, filter: ${filter}) { edges { node { id } } } }`)
      ).partners.edges.map((e: { node: { id: string } }) => e.node.id);
    expect(await list(`{ groupId: "${SEED_IDS.groups.acme}" }`)).toEqual([P.bigbox, P.retailco]);
    expect(await list('{ groupId: "nope" }')).toEqual([]);
    expect(await list('{ isSelf: true, active: true, search: "self" }')).toEqual([P.self]);
  });

  it('CR-024 partnerGroups returns a group with no members', async () => {
    const { id } = await saved(E.group, { code: 'EMPTY', name: 'Empty', memberIds: [] });
    expect(await E.group.read(id)).toMatchObject({ members: [] });
  });
});

describe('AC13 AC14 egress addresses and roles', () => {
  it('REQ-ARC-004 egressAddresses returns the configured addresses', async () => {
    expect(await query('{ egressAddresses }')).toEqual({
      egressAddresses: ['203.0.113.7', '2001:db8::7'],
    });
  });

  const mutations: [string, string][] = [
    ['upsertPartner', '(input: { code: "R", name: "R" }) { errors { code } }'],
    ['deletePartner', `(id: "${P.bigbox}") { deletedId }`],
    ['upsertPartnerGroup', '(input: { code: "R", name: "R", memberIds: [] }) { errors { code } }'],
    [
      'upsertEnvelopeProfile',
      '(input: { editype: X12, settings: { editype: "x12" } }) { errors { code } }',
    ],
    [
      'upsertChannel',
      '(input: { code: "R", name: "R", direction: OUT, type: "fake", settings: { folder: "o" } }) { errors { code } }',
    ],
    ['setChannelSecret', `(channelId: "${B.channel}", secret: {}) { errors { code } }`],
    ['testChannel', `(id: "${B.channel}") { ok }`],
  ];
  it.each(mutations)(
    'REQ-SEC-001 operators and viewers get FORBIDDEN on %s',
    async (name, rest) => {
      const roles: Role[] = ['operator', 'viewer'];
      // REQ-CH-004: only an admin sets secrets.
      if (name === 'setChannelSecret') roles.push('developer');
      for (const role of roles) {
        const { body } = await gql(ctx.yoga, `mutation { ${name}${rest} }`, await as(role));
        expect(codes(body)).toEqual(['FORBIDDEN']);
      }
    },
  );
});
