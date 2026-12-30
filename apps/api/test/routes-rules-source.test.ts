import type {
  ChannelRow,
  ChannelsRepository,
  Database,
  MappingVersionRef,
  PartnerGroupRow,
  PartnerRow,
  PartnersRepository,
  RouteRow,
  RoutesRepository,
  RuleRow,
  RulesRepository,
} from '@spur/db';
import { SpurError } from '@spur/domain';
import type { AuditEntry, RouteWrite, RuleWrite } from '@spur/graphql';
import { describe, expect, it } from 'vitest';
import { type ConfigPublisher, compiledRules, tieErrors } from '../src/sources/config-shared.ts';
import { databaseRoutesSource } from '../src/sources/routes.ts';
import { databaseRulesSource } from '../src/sources/rules.ts';
import { clock, T } from './fakes.ts';

// Unit tests of the WP-502b route and rule sources over in-memory repositories;
// routes-rules.int.test.ts runs them on Postgres with the real compiler.

const TX: Record<string, unknown> = { execute: async () => ({ rows: [] }) };
TX.transaction = async (fn: (tx: unknown) => unknown) => fn(TX);
const db = { transaction: async (fn: (tx: unknown) => unknown) => fn(TX) } as unknown as Database;
const id = (n: number) => `01940000-0000-7000-8000-${n.toString(16).padStart(12, '0')}`;
const NOBODY = id(0xff);

const pick = <R extends { id: string }>(rows: R[], ids: readonly string[]) =>
  rows.filter((r) => ids.includes(r.id));
const put = <R extends { id: string }>(rows: R[], row: R) => {
  const at = rows.findIndex((r) => r.id === row.id);
  if (at === -1) rows.push(row);
  else rows[at] = row;
};
const ok = <R>(result: { ok: R } | { errors: unknown }): R => {
  if (!('ok' in result)) throw new Error(JSON.stringify(result));
  return result.ok;
};
const errorsOf = (result: object) =>
  ((result as { errors?: { field: string[]; code: string }[] }).errors ?? []).map(
    (e) => `${e.code} ${e.field.join('.')}`,
  );

const PARTNER = id(0x10);
const GROUP = id(0x20);
const CHANNEL = id(0x30);
const PROFILE = id(0x40);
const MAPPING = id(0x50);
const OTHER_MAPPING = id(0x51);
const PUBLISHED = id(0x60);
const DRAFT = id(0x61);
const OTHERS = id(0x62);

function world(compile: ConfigPublisher['compile'] = async () => undefined) {
  const calls = { publish: 0, audit: [] as AuditEntry[] };
  const publisher: ConfigPublisher = {
    compile,
    publish: async () => {
      calls.publish += 1;
    },
  };
  const record = async (entry: AuditEntry) => {
    calls.audit.push(entry);
  };
  const partnerRows = [{ id: PARTNER } as PartnerRow];
  const groupRows: PartnerGroupRow[] = [{ id: GROUP, code: 'G', name: 'G', memberIds: [] }];
  const partners = {
    getMany: async (_tx, ids) => pick(partnerRows, ids),
    getGroups: async (_tx, ids) => pick(groupRows, ids),
    getProfiles: async (_tx, ids) =>
      ids.includes(PROFILE)
        ? [{ id: PROFILE, partnerId: null, editype: 'x12', settings: { editype: 'x12' } }]
        : [],
  } as Partial<PartnersRepository> as PartnersRepository;
  const channels = {
    getMany: async (_tx, ids) => (ids.includes(CHANNEL) ? [{ id: CHANNEL } as ChannelRow] : []),
  } as Partial<ChannelsRepository> as ChannelsRepository;

  const routeRows: RouteRow[] = [];
  const routes: RoutesRepository = {
    list: async () => [...routeRows],
    getMany: async (_tx, ids) => pick(routeRows, ids),
    codeTaken: async (_tx, code, except) =>
      routeRows.some((r) => r.code === code && r.id !== except),
    save: async (_tx, _t, row) => {
      if (row.name === 'invalid') throw new SpurError('CONFIG_INVALID', 'Invalid value');
      if (row.name === 'broken') throw new Error('db down');
      put(routeRows, row);
    },
  };

  const ruleRows: RuleRow[] = [];
  const versions: MappingVersionRef[] = [
    { id: PUBLISHED, mappingId: MAPPING, status: 'published' },
    { id: DRAFT, mappingId: MAPPING, status: 'draft' },
    { id: OTHERS, mappingId: OTHER_MAPPING, status: 'published' },
  ];
  const published = new Set([MAPPING]);
  const rules: RulesRepository = {
    list: async (_tx, f) => ruleRows.filter((r) => f.active == null || r.active === f.active),
    getMany: async (_tx, ids) => pick(ruleRows, ids),
    insert: async (_tx, _t, ruleId, fields) => put(ruleRows, { ...fields, id: ruleId }),
    update: async (_tx, ruleId, fields) => put(ruleRows, { ...fields, id: ruleId }),
    mappingsExist: async (_tx, ids) => ids.filter((m) => m === MAPPING || m === OTHER_MAPPING),
    versions: async (_tx, ids) => pick(versions, ids),
    hasPublishedVersion: async (_tx, m) => published.has(m),
  };
  const area = { db, clock, publisher };
  return {
    calls,
    record,
    ruleRows,
    published,
    routes: databaseRoutesSource({ ...area, routes, partners, channels }, T.acme),
    rules: databaseRulesSource({ ...area, rules, partners }, T.acme),
  };
}

const routeInput = (over: Partial<RouteWrite> = {}): RouteWrite => ({
  code: 'R1',
  name: 'Route',
  mode: 'translate',
  inbound: [
    {
      channelId: CHANNEL,
      editype: null,
      messageType: null,
      fixedFromPartnerId: PARTNER,
      fixedToPartnerId: null,
      unknownPartnerPolicy: 'error',
      seq: 0,
    },
  ],
  outbound: [
    {
      channelId: CHANNEL,
      editype: 'x12',
      messageType: '850',
      toPartnerId: PARTNER,
      toGroupId: GROUP,
      testIndicator: true,
      envelopeProfileId: PROFILE,
      mergePolicy: { kind: 'none' },
      seq: 0,
    },
  ],
  ...over,
});

describe('WP-502b routes source', () => {
  it('AC1 AC2 AC5 creates and updates a route as one unit, audits and publishes once each', async () => {
    const w = world();
    const made = ok(await w.routes.upsert(routeInput({ active: false }), w.record));
    expect(made).toMatchObject({ active: false, settings: {} });
    expect(made.inbound[0]?.editype).toBeNull();
    expect(made.outbound[0]?.testIndicator).toBe(true);
    const updated = ok(
      await w.routes.upsert(
        routeInput({
          id: made.id,
          name: 'Renamed',
          outbound: [
            {
              ...(routeInput().outbound[0] as RouteWrite['outbound'][number]),
              testIndicator: false,
            },
          ],
        }),
        w.record,
      ),
    );
    // SPEC-Q-268: `active` left out keeps the stored value.
    expect(updated).toMatchObject({ id: made.id, name: 'Renamed', active: false });
    expect(updated.outbound[0]?.testIndicator).toBe(false);
    expect(updated.outbound[0]?.id).not.toBe(made.outbound[0]?.id);
    expect(w.calls.publish).toBe(2);
    expect(w.calls.audit.map((a) => [a.action, a.entityType, a.before === null])).toEqual([
      ['upsertRoute', 'route', true],
      ['upsertRoute', 'route', false],
    ]);
    expect(await w.routes.list()).toEqual([updated]);
    expect(await w.routes.getRoutes([NOBODY, made.id])).toEqual([null, updated]);
  });

  it('AC4 REQ-SEC-001 unknown ids and a duplicate code are user errors; nothing is published', async () => {
    const w = world();
    ok(await w.routes.upsert(routeInput(), w.record));
    const leg = routeInput().outbound[0] as RouteWrite['outbound'][number];
    const result = await w.routes.upsert(
      routeInput({
        inbound: [
          {
            ...(routeInput().inbound[0] as RouteWrite['inbound'][number]),
            channelId: NOBODY,
            fixedToPartnerId: NOBODY,
          },
        ],
        outbound: [{ ...leg, toGroupId: NOBODY, envelopeProfileId: NOBODY }],
      }),
      w.record,
    );
    expect(errorsOf(result)).toEqual([
      'CONFLICT input.code',
      'NOT_FOUND input.inbound.0.channelId',
      'NOT_FOUND input.inbound.0.fixedToPartnerId',
      'NOT_FOUND input.outbound.0.toGroupId',
      'NOT_FOUND input.outbound.0.envelopeProfileId',
    ]);
    expect(errorsOf(await w.routes.upsert(routeInput({ id: NOBODY }), w.record))).toEqual([
      'NOT_FOUND input.id',
    ]);
    expect(w.calls.publish).toBe(1);
  });

  it('REQ-DB-004 a value the repository rejects is a user error; other failures throw', async () => {
    const w = world();
    expect(errorsOf(await w.routes.upsert(routeInput({ name: 'invalid' }), w.record))).toEqual([
      'CONFIG_INVALID input',
    ]);
    await expect(w.routes.upsert(routeInput({ name: 'broken' }), w.record)).rejects.toThrow(
      'db down',
    );
    expect(w.calls.publish).toBe(0);
  });
});

const ruleInput = (over: Partial<RuleWrite> = {}): RuleWrite => ({
  fromEditype: 'x12',
  fromMessageType: '850',
  mappingId: MAPPING,
  ...over,
});

describe('WP-502b rules source', () => {
  it('AC1 AC2 SPEC-Q-268 creates with defaults, keeps left-out fields, clears on null', async () => {
    const w = world();
    const made = ok(
      await w.rules.upsert(ruleInput({ fromPartnerId: PARTNER, priority: 3 }), w.record),
    );
    expect(made).toMatchObject({
      alt: '',
      fromPartnerId: PARTNER,
      fromGroupId: null,
      pinnedVersionId: null,
      priority: 3,
      active: true,
    });
    const updated = ok(
      await w.rules.upsert(
        ruleInput({ id: made.id, fromPartnerId: null, pinnedVersionId: PUBLISHED }),
        w.record,
      ),
    );
    expect(updated).toMatchObject({ fromPartnerId: null, priority: 3, pinnedVersionId: PUBLISHED });
    expect(w.calls.audit.map((a) => [a.action, a.entityType])).toEqual([
      ['upsertTranslationRule', 'translation_rule'],
      ['upsertTranslationRule', 'translation_rule'],
    ]);
    expect(await w.rules.getRules([made.id, NOBODY])).toEqual([updated, null]);
    expect(await w.rules.list({ active: true })).toEqual([updated]);
  });

  it('AC4 unknown referenced ids are NOT_FOUND user errors', async () => {
    const w = world();
    const result = await w.rules.upsert(
      ruleInput({
        fromPartnerId: NOBODY,
        fromGroupId: NOBODY,
        toPartnerId: NOBODY,
        toGroupId: NOBODY,
        mappingId: NOBODY,
        pinnedVersionId: NOBODY,
      }),
      w.record,
    );
    expect(errorsOf(result)).toEqual([
      'NOT_FOUND input.fromPartnerId',
      'NOT_FOUND input.fromGroupId',
      'NOT_FOUND input.toPartnerId',
      'NOT_FOUND input.toGroupId',
      'NOT_FOUND input.mappingId',
      'NOT_FOUND input.pinnedVersionId',
    ]);
    expect(errorsOf(await w.rules.upsert(ruleInput({ id: NOBODY }), w.record))).toEqual([
      'NOT_FOUND input.id',
    ]);
    expect(w.calls.publish).toBe(0);
  });

  it('AC6 Q-027 an active rule must resolve to a published version of its mapping', async () => {
    const w = world();
    w.published.delete(MAPPING);
    expect(errorsOf(await w.rules.upsert(ruleInput(), w.record))).toEqual([
      'CONFIG_INVALID input.mappingId',
    ]);
    expect(errorsOf(await w.rules.upsert(ruleInput({ pinnedVersionId: DRAFT }), w.record))).toEqual(
      ['CONFIG_INVALID input.pinnedVersionId'],
    );
    expect(
      errorsOf(await w.rules.upsert(ruleInput({ pinnedVersionId: OTHERS }), w.record)),
    ).toEqual(['CONFIG_INVALID input.pinnedVersionId']);
    // An inactive rule may wait for its mapping to be published.
    ok(await w.rules.upsert(ruleInput({ active: false }), w.record));
    expect(w.calls.publish).toBe(1);
  });

  it('AC7 a tie in the compiled rules refuses the save with AMBIGUOUS_TRANSLATION', async () => {
    const w = world(async () => ({
      translationRules: [
        { id: 'a', fromEditype: 'x12', fromMessageType: '850', alt: '', priority: 0 },
        { id: 'b', fromEditype: 'x12', fromMessageType: '850', alt: '', priority: 0 },
      ],
      partnerGroups: [],
    }));
    const result = await w.rules.upsert(ruleInput(), w.record);
    expect(result).toEqual({
      errors: [
        {
          field: ['input', 'priority'],
          code: 'AMBIGUOUS_TRANSLATION',
          message:
            'Translation rules a and b would tie on score and priority (for any sender and receiver)',
        },
      ],
    });
    expect(w.calls).toEqual({ publish: 0, audit: [expect.anything()] });
  });

  it('AC8 resolve maps the engine result onto stored rules, or NO_TRANSLATION', async () => {
    const compiled = {
      translationRules: [] as Record<string, unknown>[],
      partnerGroups: [{ id: GROUP, partnerIds: [PARTNER] }],
    };
    const w = world(async () => compiled);
    const general = ok(await w.rules.upsert(ruleInput(), w.record));
    const specific = ok(await w.rules.upsert(ruleInput({ fromGroupId: GROUP }), w.record));
    const compiledOf = (r: Omit<RuleRow, 'archivedAt'>) => ({
      id: r.id,
      fromEditype: r.fromEditype,
      fromMessageType: r.fromMessageType,
      alt: r.alt,
      ...(r.fromGroupId === null ? {} : { fromGroupId: r.fromGroupId }),
      mappingId: r.mappingId,
      mappingVersionId: PUBLISHED,
      priority: r.priority,
    });
    compiled.translationRules = [compiledOf(general), compiledOf(specific)];
    expect(
      await w.rules.resolve({ fromEditype: 'x12', fromMessageType: '850', fromPartnerId: PARTNER }),
    ).toEqual({
      rule: specific,
      score: 2,
      candidates: [
        { rule: specific, score: 2 },
        { rule: general, score: 0 },
      ],
      errorCode: null,
    });
    expect(await w.rules.resolve({ fromEditype: 'x12', fromMessageType: '810' })).toEqual({
      rule: null,
      score: null,
      candidates: [],
      errorCode: 'NO_TRANSLATION',
    });
    const none = world();
    expect(
      (
        await none.rules.resolve({
          fromEditype: 'x12',
          fromMessageType: '850',
          toPartnerId: PARTNER,
        })
      ).errorCode,
    ).toBe('NO_TRANSLATION');
  });
});

describe('WP-502b ambiguity check (Q-262)', () => {
  it('REQ-PRT-010 tieErrors names both rules and an example sender and receiver', () => {
    const rule = { fromEditype: 'x12', fromMessageType: '850', alt: '', priority: 0 } as const;
    const errors = tieErrors(
      {
        translationRules: [
          {
            ...rule,
            id: 'r1',
            fromGroupId: 'g1',
            toPartnerId: 'p9',
            mappingId: 'm',
            mappingVersionId: 'v',
          },
          {
            ...rule,
            id: 'r2',
            fromGroupId: 'g2',
            toPartnerId: 'p9',
            mappingId: 'm',
            mappingVersionId: 'v',
          },
        ],
        partnerGroups: [
          { id: 'g1', code: 'G1', partnerIds: ['p1'] },
          { id: 'g2', code: 'G2', partnerIds: ['p1'] },
        ],
      } as never,
      ['input'],
    );
    expect(errors).toEqual([
      {
        field: ['input'],
        code: 'AMBIGUOUS_TRANSLATION',
        message:
          'Translation rules r1 and r2 would tie on score and priority (for sender p1 and receiver p9)',
      },
    ]);
  });

  it('compiledRules reads only results that carry rules and groups', () => {
    expect(compiledRules(undefined)).toBeUndefined();
    expect(compiledRules({ translationRules: [] })).toBeUndefined();
    const full = { translationRules: [], partnerGroups: [] };
    expect(compiledRules(full)).toBe(full);
  });
});
