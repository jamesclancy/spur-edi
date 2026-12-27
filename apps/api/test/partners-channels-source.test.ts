import { createMemoryTrackingStore, MemorySecretStore } from '@spur/adapters-local';
import { createChannelStateStore } from '@spur/channels';
import {
  createFakeInboundAdapter,
  createFakeOutboundAdapter,
  FakeRemote,
} from '@spur/channels/testing';
import type {
  ChannelRow,
  ChannelsRepository,
  Database,
  EnvelopeProfileRow,
  PartnerGroupRow,
  PartnerReference,
  PartnerRow,
  PartnersRepository,
} from '@spur/db';
import { SpurError } from '@spur/domain';
import type { AuditEntry } from '@spur/graphql';
import { describe, expect, it } from 'vitest';
import { apiChannelRegistry } from '../src/channel-registry.ts';
import { apiEnvSchema } from '../src/config.ts';
import { databaseChannelsSource } from '../src/sources/channels.ts';
import type { ConfigPublisher } from '../src/sources/config-shared.ts';
import { databasePartnersSource } from '../src/sources/partners.ts';
import { clock, offlineChannelClients, T } from './fakes.ts';

// Unit tests of the WP-502 partner and channel sources over in-memory repositories;
// partners-channels.int.test.ts runs them on Postgres.

const TX: Record<string, unknown> = { execute: async () => ({ rows: [] }) };
TX.transaction = async (fn: (tx: unknown) => unknown) => fn(TX);
const db = { transaction: async (fn: (tx: unknown) => unknown) => fn(TX) } as unknown as Database;
const NOBODY = '01940000-0000-7000-8000-0000000000ff';

function harness(compileError: unknown = null) {
  const calls = { publish: 0, audit: [] as AuditEntry[] };
  const publisher: ConfigPublisher = {
    compile: async () => {
      if (compileError !== null) throw compileError;
    },
    publish: async () => {
      calls.publish += 1;
    },
  };
  const record = async (entry: AuditEntry) => {
    calls.audit.push(entry);
  };
  return { calls, publisher, record };
}

const pick = <R extends { id: string }>(rows: R[], ids: readonly string[]) =>
  rows.filter((r) => ids.includes(r.id));
const put = <R extends { id: string }>(rows: R[], row: R) => {
  const at = rows.findIndex((r) => r.id === row.id);
  if (at === -1) rows.push(row);
  else rows[at] = { ...rows[at], ...row };
};

function partnersSetup(compileError?: unknown) {
  const partners: PartnerRow[] = [];
  const groups: PartnerGroupRow[] = [];
  const profiles: EnvelopeProfileRow[] = [];
  const uses: PartnerReference[] = [];
  const repo: PartnersRepository = {
    list: async (_tx, _f, { offset, limit }) => partners.slice(offset, offset + limit),
    getMany: async (_tx, ids) => pick(partners, ids),
    codeTaken: async (_tx, code, id) => partners.some((p) => p.code === code && p.id !== id),
    identifiersTaken: async (_tx, wanted, id) =>
      wanted.filter((w) =>
        partners.some((p) => p.id !== id && p.identifiers.some((i) => i.value === w.value)),
      ),
    insert: async (_tx, _t, id, fields) => put(partners, { ...fields, id, identifiers: [] }),
    update: async (_tx, id, fields) => put(partners, { ...fields, id } as PartnerRow),
    replaceIdentifiers: async (_tx, _t, id, rows) =>
      put(partners, { id, identifiers: [...rows] } as PartnerRow),
    references: async () => uses,
    delete: async (_tx, id) => {
      partners.splice(
        partners.findIndex((p) => p.id === id),
        1,
      );
    },
    listGroups: async (_tx, _s, { offset, limit }) => groups.slice(offset, offset + limit),
    getGroups: async (_tx, ids) => pick(groups, ids),
    groupsOf: async (_tx, ids) => groups.filter((g) => g.memberIds.some((m) => ids.includes(m))),
    groupCodeTaken: async (_tx, code, id) => groups.some((g) => g.code === code && g.id !== id),
    saveGroup: async (_tx, _t, group) => put(groups, group),
    getProfiles: async (_tx, ids) => pick(profiles, ids),
    profilesOf: async (_tx, ids) => profiles.filter((p) => ids.includes(p.partnerId ?? '')),
    insertProfile: async (_tx, _t, id, fields) => put(profiles, { ...fields, id }),
    updateProfile: async (_tx, id, fields) => put(profiles, { ...fields, id }),
  };
  const h = harness(compileError);
  const source = databasePartnersSource(
    { db, clock, publisher: h.publisher, partners: repo },
    T.acme,
  );
  return { ...h, source, uses };
}
const ok = <R>(result: { ok: R } | { errors: unknown } | null): R => {
  if (result === null || !('ok' in result)) throw new Error(JSON.stringify(result));
  return result.ok;
};
const errorsOf = (result: object | null) =>
  ((result as { errors?: { field: string[]; code: string }[] }).errors ?? []).map(
    (e) => `${e.code} ${e.field.join('.')}`,
  );

describe('WP-502 partners source', () => {
  const id = { standard: 'x12', qualifier: 'ZZ', value: 'one' };

  it('REQ-API-008 REQ-API-004 WP-317 AC4 upsertPartner stores defaults, keeps identifier ids and audits', async () => {
    const { source, record, calls } = partnersSetup();
    const made = ok(
      await source.upsertPartner({ code: 'A', name: 'A', identifiers: [id] }, record),
    );
    expect(made).toMatchObject({
      ackSlaMinutes: null,
      isSelf: false,
      active: true,
      attributes: {},
    });
    const again = ok(
      await source.upsertPartner(
        {
          id: made.id,
          code: 'A',
          name: 'B',
          ackSlaMinutes: 5,
          identifiers: [id, { ...id, value: 'two' }],
        },
        record,
      ),
    );
    expect(again.ackSlaMinutes).toBe(5);
    expect(again.identifiers[0]).toEqual(made.identifiers[0]);
    expect(again.identifiers[1]?.id).not.toBe(made.identifiers[0]?.id);
    const kept = ok(await source.upsertPartner({ id: made.id, code: 'A', name: 'B' }, record));
    expect(kept.ackSlaMinutes).toBe(5);
    const cleared = ok(
      await source.upsertPartner(
        { id: made.id, code: 'A', name: 'B', ackSlaMinutes: null },
        record,
      ),
    );
    expect(cleared).toMatchObject({ ackSlaMinutes: null, identifiers: again.identifiers });
    expect(calls.publish).toBe(4);
    expect(calls.audit.map((a) => [a.action, a.entityType, a.entityId])).toEqual(
      Array(4).fill(['upsertPartner', 'partner', made.id]),
    );
    expect(calls.audit[0]?.before).toBeNull();
    expect(calls.audit[1]?.before).toEqual(calls.audit[0]?.after);
  });

  it('REQ-API-004 refused changes name the field and publish nothing', async () => {
    const { source, record, calls, uses } = partnersSetup();
    const a = ok(await source.upsertPartner({ code: 'A', name: 'A', identifiers: [id] }, record));
    ok(await source.upsertPartnerGroup({ code: 'G', name: 'G', memberIds: [a.id] }, record));
    const before = { publish: calls.publish, audits: calls.audit.length };
    const x12 = { editype: 'x12' as const, settings: { editype: 'x12' } };
    uses.push('routes', 'groups');
    const results = [
      await source.upsertPartner({ code: 'A', name: 'x', identifiers: [id] }, record),
      await source.upsertPartner({ id: NOBODY, code: 'B', name: 'x' }, record),
      await source.upsertPartnerGroup({ code: 'G', name: 'x', memberIds: [NOBODY] }, record),
      await source.upsertPartnerGroup({ id: NOBODY, code: 'H', name: 'x', memberIds: [] }, record),
      await source.upsertEnvelopeProfile({ ...x12, id: NOBODY }, record),
      await source.upsertEnvelopeProfile({ ...x12, partnerId: NOBODY }, record),
      await source.deletePartner(a.id, record),
    ].map(errorsOf);
    expect(results).toEqual([
      ['CONFLICT input.code', 'CONFLICT input.identifiers.0'],
      ['NOT_FOUND input.id'],
      ['CONFLICT input.code', 'NOT_FOUND input.memberIds.0'],
      ['NOT_FOUND input.id'],
      ['NOT_FOUND input.id'],
      ['NOT_FOUND input.partnerId'],
      ['CONFLICT id'],
    ]);
    expect({ publish: calls.publish, audits: calls.audit.length }).toEqual(before);
    expect(await source.deletePartner(NOBODY, record)).toBeNull();
  });

  it('REQ-ARC-006 a configuration that does not compile is refused', async () => {
    const { source, record, calls } = partnersSetup(new SpurError('CONFIG_INVALID', 'Broken'));
    const result = await source.upsertPartner({ code: 'A', name: 'A' }, record);
    expect(errorsOf(result)).toEqual(['CONFIG_INVALID input']);
    // The audit row is in the same transaction, which rolls back.
    expect(calls.publish).toBe(0);
  });

  it('REQ-API-002 batch reads answer in the order of their ids', async () => {
    const { source, record } = partnersSetup();
    const a = ok(await source.upsertPartner({ code: 'A', name: 'A' }, record));
    const g = ok(
      await source.upsertPartnerGroup({ code: 'G', name: 'G', memberIds: [a.id] }, record),
    );
    const x12 = { editype: 'x12' as const, settings: { editype: 'x12' } };
    const e = ok(await source.upsertEnvelopeProfile({ ...x12, partnerId: a.id }, record));
    // A profile keeps its partner unless null is given (SPEC-Q-268).
    expect(ok(await source.upsertEnvelopeProfile({ ...x12, id: e.id }, record))).toEqual(e);
    expect(await source.getPartners([NOBODY, a.id])).toEqual([null, a]);
    expect(await source.getPartnerGroups([NOBODY, g.id])).toEqual([null, g]);
    expect(await source.getEnvelopeProfiles([e.id, NOBODY])).toEqual([e, null]);
    expect(await source.groupsOfPartners([NOBODY, a.id])).toEqual([[], [g]]);
    expect(await source.envelopeProfilesOfPartners([a.id, NOBODY])).toEqual([[e], []]);
    expect(await source.listPartners({}, { offset: 0, limit: 5 })).toEqual([a]);
    expect(await source.listPartnerGroups(null, { offset: 1, limit: 5 })).toEqual([]);
    ok(await source.deletePartner(a.id, record));
    expect(await source.getPartners([a.id])).toEqual([null]);
  });
});

function channelsSetup(tracking?: ReturnType<typeof createMemoryTrackingStore>) {
  const rows: ChannelRow[] = [];
  const repo: ChannelsRepository = {
    list: async (_tx, direction) =>
      rows.filter((r) => direction === null || r.direction === direction),
    getMany: async (_tx, ids) => pick(rows, ids),
    codeTaken: async (_tx, code, id) => rows.some((r) => r.code === code && r.id !== id),
    insert: async (_tx, _t, id, fields, parser) =>
      put(rows, {
        ...fields,
        settings: parser.parse(fields.type, fields.settings),
        id,
        secretRef: null,
      }),
    update: async (_tx, id, fields) => put(rows, { ...fields, id } as ChannelRow),
    setSecretRef: async (_tx, id, secretRef) => put(rows, { id, secretRef } as ChannelRow),
  };
  const h = harness();
  const registry = apiChannelRegistry({
    ...offlineChannelClients,
    clock,
    localdir: false,
    destinations: { enforce: false, allowedNetworks: [] },
  });
  const remote = new FakeRemote({ clock });
  registry.registerInbound(createFakeInboundAdapter(remote));
  registry.registerOutbound(createFakeOutboundAdapter(remote));
  const secrets = new MemorySecretStore();
  const deps = { db, clock, publisher: h.publisher, channels: repo, registry, secrets };
  const source = databaseChannelsSource(
    { ...deps, egressAddresses: ['192.0.2.1'], ...(tracking ? { tracking } : {}) },
    T.acme,
  );
  return { ...h, source, rows, secrets, remote };
}
const out = {
  code: 'C',
  name: 'C',
  direction: 'out' as const,
  type: 'fake',
  settings: { folder: 'x' },
};

describe('WP-502 channels source', () => {
  it('REQ-DB-004 upsert checks the type, direction, settings and template', async () => {
    const { source, record, calls } = channelsSetup();
    const results = [];
    for (const over of [
      { type: 'pigeon' },
      { type: 'imap' },
      { settings: { folder: 1 }, filenameTemplate: '{nope}' },
      { id: NOBODY },
    ]) {
      results.push(errorsOf(await source.upsert({ ...out, ...over }, record)));
    }
    expect(results).toEqual([
      ['CONFIG_INVALID input.type'],
      ['CONFIG_INVALID input.direction'],
      ['CONFIG_INVALID input.settings.folder', 'CONFIG_INVALID input.filenameTemplate'],
      ['NOT_FOUND input.id'],
    ]);
    expect(calls).toEqual({ publish: 0, audit: [] });
  });

  it('REQ-CH-004 REQ-CH-005 upsert, secret and connection test', async () => {
    const { source, record, calls, secrets, remote, rows } = channelsSetup();
    const made = ok(await source.upsert(out, record));
    expect(made).toMatchObject({ timezone: 'UTC', hasSecret: false, lastSuccessAt: null });
    expect(errorsOf(await source.upsert(out, record))).toEqual(['CONFLICT input.code']);
    expect(errorsOf(await source.setSecret(made.id, { pin: 'p' }, record))).toEqual([
      'CONFIG_INVALID secret.pin',
      'CONFIG_INVALID secret.password',
    ]);
    const set = ok(await source.setSecret(made.id, { password: remote.password }, record));
    expect(set.hasSecret).toBe(true);
    expect(await secrets.get(rows[0]?.secretRef ?? '')).toEqual({ password: remote.password });
    expect(JSON.stringify(calls.audit)).not.toContain(remote.password);
    expect(await source.test(made.id)).toMatchObject({ ok: true, errorCode: null });
    const zoned = ok(await source.upsert({ ...out, id: made.id, timezone: 'Asia/Tokyo' }, record));
    expect(ok(await source.upsert({ ...out, id: made.id }, record))).toEqual(zoned);
    expect(await source.getChannels([NOBODY, made.id])).toEqual([null, zoned]);
    expect(await source.list('in')).toEqual([]);
    expect(await source.setSecret(NOBODY, {}, record)).toBeNull();
    expect(await source.test(NOBODY)).toBeNull();
    expect(source.egressAddresses()).toEqual(['192.0.2.1']);
    expect(calls.publish).toBe(4);
  });

  it('REQ-CH-004 REQ-SEC-003 WP-707 AC5 AC9 a database channel: identifiers checked, password never returned', async () => {
    const { source, record, calls, rows } = channelsSetup();
    const db = {
      ...out,
      code: 'PARTNER-DB',
      type: 'database',
      settings: { host: 'db.partner.test', database: 'erp', user: 'spur', table: 'orders' },
    };
    const bad = { ...db, settings: { ...db.settings, table: 'orders;drop' } };
    expect(errorsOf(await source.upsert(bad, record))).toEqual([
      'CONFIG_INVALID input.settings.table',
    ]);
    const made = ok(await source.upsert(db, record));
    const password = 'database-password-never-returned';
    const set = ok(await source.setSecret(made.id, { password, caCert: 'PEM' }, record));
    expect(set.hasSecret).toBe(true);
    const answers = [set, await source.getChannels([made.id]), await source.list('out'), rows];
    expect(JSON.stringify([answers, calls.audit])).not.toContain(password);
  });

  it('REQ-CH-011 CR-033 lastSuccessAt comes from the channel health entry', async () => {
    const tracking = createMemoryTrackingStore({ clock });
    const { source, record } = channelsSetup(tracking);
    const made = ok(await source.upsert(out, record));
    expect(made.lastSuccessAt).toBeNull();
    await createChannelStateStore(tracking, clock, T.acme).recordPollSuccess(made.id);
    const [read] = await source.getChannels([made.id]);
    expect(read?.lastSuccessAt).toBe(clock.now().toISOString());
    expect((await source.list('out'))[0]?.lastSuccessAt).toBe(clock.now().toISOString());
  });

  it('WP-608g AC5 REQ-CH-011 REQ-SEC-001 consecutiveFailures and lastErrorCode come from the health entry of the caller tenant', async () => {
    const tracking = createMemoryTrackingStore({ clock });
    const { source, record } = channelsSetup(tracking);
    const made = ok(await source.upsert(out, record));
    // Another tenant's entry under the same channel id is never read (REQ-SEC-001).
    await createChannelStateStore(tracking, clock, T.globex).recordPollFailure(made.id, 'OTHER');
    expect((await source.getChannels([made.id]))[0]).toMatchObject({
      consecutiveFailures: 0,
      lastErrorCode: null,
    });
    const state = createChannelStateStore(tracking, clock, T.acme);
    await state.recordPollFailure(made.id, 'CHANNEL_UNREACHABLE');
    await state.recordPollFailure(made.id, 'CHANNEL_AUTH');
    const health = { consecutiveFailures: 2, lastErrorCode: 'CHANNEL_AUTH', lastSuccessAt: null };
    expect((await source.getChannels([made.id]))[0]).toMatchObject(health);
    expect((await source.list('out'))[0]).toMatchObject(health);
  });

  it('REQ-SEC-003 a change that cannot be audited leaves the stored secret alone', async () => {
    const { source, record, secrets, rows } = channelsSetup();
    const { id } = ok(await source.upsert(out, record));
    ok(await source.setSecret(id, { password: 'old' }, record));
    const broken = async () => {
      throw new Error('audit down');
    };
    await expect(source.setSecret(id, { password: 'new' }, broken)).rejects.toThrow('audit down');
    expect(await secrets.get(rows[0]?.secretRef ?? '')).toEqual({ password: 'old' });
  });

  it('REQ-CH-001 the registry has every section 11 type; localdir only when asked', () => {
    const types = (localdir: boolean) =>
      apiChannelRegistry({
        ...offlineChannelClients,
        clock,
        localdir,
        destinations: { enforce: false, allowedNetworks: [] },
      })
        .types()
        .map((t) => t.type);
    expect(types(false)).toEqual(
      expect.arrayContaining(['sftp', 'ftp', 's3', 'as2', 'imap', 'database']),
    );
    expect(types(false)).not.toContain('localdir');
    expect(types(true)).toContain('localdir');
  });

  it('REQ-ARC-004 SPUR_EGRESS_ADDRESSES is a list of IP addresses', () => {
    const field = apiEnvSchema.shape.SPUR_EGRESS_ADDRESSES;
    expect(field.parse(undefined)).toEqual([]);
    expect(field.parse('192.0.2.1, 2001:db8::1,')).toEqual(['192.0.2.1', '2001:db8::1']);
    expect(field.safeParse('example.com').success).toBe(false);
  });
});
