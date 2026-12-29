import { TestClock } from '@spur/adapters-local';
import { findSecretKeys, SpurError } from '@spur/domain';
import type { CompiledConfig } from '@spur/ports';
import { describe, expect, it } from 'vitest';
import {
  assembleConfig,
  type ConfigRows,
  dropDanglingReferences,
  hookMappingCodes,
  parseTestIndicator,
  resolveRuleVersions,
} from '../src/assemble.ts';
import { canonicalJson, configChecksum, sha256Hex } from '../src/canonical.ts';

const T = '0190a000-0000-7000-8000-00000000000a';
const OTHER = '0190a000-0000-7000-8000-00000000000b';
const id = (n: number) => `0190a000-0000-7000-8000-${n.toString(16).padStart(12, '0')}`;
const AT = new Date('2026-12-01T00:00:00.000Z');

/** One tenant's rows covering every table the compiler reads. */
function rows(): ConfigRows {
  return {
    partners: [
      {
        id: id(1),
        tenantId: T,
        code: 'SELF',
        name: 'Self',
        isSelf: true,
        active: true,
        ackSlaMinutes: 60,
        attributes: {},
      },
      {
        id: id(2),
        tenantId: T,
        code: 'RETAILCO',
        name: 'RetailCo',
        isSelf: false,
        active: true,
        ackSlaMinutes: 120,
        attributes: { duplicateControlNumberPolicy: 'warn' },
      },
    ],
    identifiers: [
      { id: id(11), tenantId: T, partnerId: id(2), standard: 'x12', qualifier: 'ZZ', value: 'RC' },
      {
        id: id(10),
        tenantId: T,
        partnerId: id(2),
        standard: 'edifact',
        qualifier: '14',
        value: '4000',
      },
    ],
    groups: [{ id: id(20), tenantId: T, code: 'TRADING', name: 'Trading' }],
    groupMembers: [
      { tenantId: T, groupId: id(20), partnerId: id(2) },
      // A member that is not an active partner (the reader dropped it from `partners`).
      { tenantId: T, groupId: id(20), partnerId: id(3) },
    ],
    envelopeProfiles: [
      { id: id(30), tenantId: T, partnerId: id(2), editype: 'x12', settings: { editype: 'x12' } },
      {
        id: id(31),
        tenantId: T,
        partnerId: null,
        editype: 'edifact',
        settings: { editype: 'edifact' },
      },
    ],
    grammars: [
      {
        id: id(41),
        tenantId: T,
        editype: 'edifact',
        messageType: 'ORDERS',
        version: 1,
        status: 'published',
        extendsId: id(40),
        body: { a: 1 },
        checksum: 'g2',
      },
      {
        id: id(40),
        tenantId: null,
        editype: 'edifact',
        messageType: 'ORDERS',
        version: 1,
        status: 'published',
        extendsId: null,
        body: {},
        checksum: 'g1',
      },
    ],
    mappings: [
      {
        id: id(50),
        tenantId: T,
        code: 'ORD',
        name: 'Orders',
        fromEditype: 'edifact',
        fromMessageType: 'ORDERS',
        toEditype: 'json',
        toMessageType: 'order',
        currentVersionId: id(52),
      },
    ],
    publishedVersions: [1, 2, 3].map((v) => ({
      id: id(50 + v),
      tenantId: T,
      mappingId: id(50),
      version: v,
      source: `src ${v}`,
      compiledJs: `js ${v}`,
      sourceMap: v === 3 ? null : `map ${v}`,
      sdkVersion: '1.0.0',
      sourceHash: `h${v}`,
      status: 'published',
      notes: null,
      createdBy: id(99),
      createdAt: AT,
    })),
    rules: [
      {
        id: id(61),
        tenantId: T,
        fromEditype: 'edifact',
        fromMessageType: 'ORDERS',
        alt: '',
        fromPartnerId: id(2),
        fromGroupId: null,
        toPartnerId: null,
        toGroupId: null,
        mappingId: id(50),
        pinnedVersionId: id(51),
        priority: 1,
        active: true,
      },
      {
        id: id(60),
        tenantId: T,
        fromEditype: 'edifact',
        fromMessageType: 'ORDERS',
        alt: '',
        fromPartnerId: null,
        fromGroupId: id(20),
        toPartnerId: null,
        toGroupId: null,
        mappingId: id(50),
        pinnedVersionId: null,
        priority: 0,
        active: true,
      },
    ],
    codeLists: [
      {
        id: id(70),
        tenantId: T,
        code: 'uom',
        name: 'Units',
        columns: ['x12', 'edifact'],
        updatedAt: AT,
      },
    ],
    codeListEntries: [
      { tenantId: T, listId: id(70), key: 'PCE', values: { x12: 'EA', edifact: 'PCE' } },
      { tenantId: T, listId: id(70), key: 'KGM', values: { x12: 'KG', edifact: 'KGM' } },
    ],
    channels: [
      {
        id: id(80),
        tenantId: T,
        code: 'SFTP-IN',
        name: 'In',
        direction: 'in',
        type: 'sftp',
        settings: { host: 'h' },
        secretRef: 'channel/sftp-in',
        scheduleCron: '*/5 * * * *',
        timezone: 'UTC',
        filenameTemplate: null,
        archive: true,
        active: true,
      },
      {
        id: id(81),
        tenantId: T,
        code: 'HTTP-OUT',
        name: 'Out',
        direction: 'out',
        type: 'http',
        settings: {},
        secretRef: null,
        scheduleCron: null,
        timezone: 'UTC',
        filenameTemplate: '{id}.json',
        archive: false,
        active: true,
      },
    ],
    routes: [
      {
        id: id(90),
        tenantId: T,
        code: 'ORDERS',
        name: 'Orders',
        mode: 'translate',
        active: true,
        settings: {},
      },
    ],
    inbound: [
      {
        id: id(92),
        tenantId: T,
        routeId: id(90),
        channelId: id(80),
        editype: 'auto',
        messageType: null,
        fixedFromPartnerId: null,
        fixedToPartnerId: null,
        unknownPartnerPolicy: 'error',
        seq: 2,
      },
      {
        id: id(91),
        tenantId: T,
        routeId: id(90),
        channelId: id(80),
        editype: 'edifact',
        messageType: 'ORDERS',
        fixedFromPartnerId: id(2),
        fixedToPartnerId: id(1),
        unknownPartnerPolicy: 'accept',
        seq: 1,
      },
    ],
    outbound: [
      {
        id: id(93),
        tenantId: T,
        routeId: id(90),
        channelId: id(81),
        editype: 'json',
        messageType: null,
        toPartnerId: id(2),
        toGroupId: null,
        testIndicator: 'false',
        envelopeProfileId: null,
        mergePolicy: { kind: 'none' },
        seq: 1,
      },
      {
        id: id(94),
        tenantId: T,
        routeId: id(90),
        channelId: id(81),
        editype: null,
        messageType: null,
        toPartnerId: null,
        toGroupId: id(20),
        testIndicator: null,
        envelopeProfileId: id(30),
        mergePolicy: { kind: 'window', windowSeconds: 60 },
        seq: 2,
      },
    ],
  };
}

const reversed = (input: ConfigRows): ConfigRows =>
  Object.fromEntries(
    Object.entries(input).map(([k, v]) => [k, [...v].reverse()]),
  ) as unknown as ConfigRows;

const clock = () => new TestClock('2026-12-21T12:00:00.000Z');

function spurError(fn: () => unknown): SpurError {
  try {
    fn();
  } catch (error) {
    if (error instanceof SpurError) return error;
    throw error;
  }
  throw new Error('expected a SpurError');
}

describe('WP-712 tenant alert rules in the snapshot (CR-042)', () => {
  const alertRules = [
    {
      name: 'Partner errors',
      on: { errorCodes: ['CHANNEL_AUTH' as const], partnerIds: [id(2)] },
      notify: { kind: 'email' as const, to: ['ops@example.com'] },
    },
    {
      name: 'Overdue acks',
      on: { ackOverdue: true },
      notify: { kind: 'webhook' as const, urlSecretRef: `alert/${T}/${id(90)}` },
    },
  ];

  it('REQ-ARC-006 WP-712 AC1 the snapshot carries the tenant alert rules as set, in order', () => {
    const config = assembleConfig(T, rows(), clock(), { alertRules });
    expect(config.alertRules).toEqual(alertRules);
    expect(findSecretKeys(config)).toEqual([]);
  });

  it('REQ-ARC-006 WP-712 AC6 no rules give an empty list and the checksum of a config without them', () => {
    const none = assembleConfig(T, rows(), clock());
    expect(none.alertRules).toEqual([]);
    const {
      version: _v,
      checksum: _c,
      builtAt: _b,
      alertRules: _a,
      webhooks: _w,
      ...content
    } = none;
    expect(none.checksum).toBe(sha256Hex(canonicalJson(content)));
    const some = assembleConfig(T, rows(), clock(), { alertRules });
    expect(some.checksum).not.toBe(none.checksum);
  });
});

describe('WP-811 webhook subscriptions in the snapshot (CR-092)', () => {
  const sub = (n: number, active: boolean) => ({
    id: id(100 + n),
    name: `Hook ${n}`,
    events: ['sent' as const],
    includeTest: n === 1,
    active,
    secretRef: `webhook/${T}/${id(200 + n)}`,
    urlSet: true,
    rotationEndsAt: '2026-12-30T00:00:00.000Z',
  });

  it('REQ-ARC-006 REQ-SEC-003 WP-811 AC1 active subscriptions only, by ref, in order', () => {
    const webhooks = [sub(1, true), sub(2, false), { ...sub(3, true), partnerIds: [id(2)] }];
    const config = assembleConfig(T, rows(), clock(), { webhooks });
    expect(config.webhooks).toEqual([
      {
        id: id(101),
        name: 'Hook 1',
        events: ['sent'],
        includeTest: true,
        secretRef: sub(1, true).secretRef,
      },
      {
        id: id(103),
        name: 'Hook 3',
        events: ['sent'],
        partnerIds: [id(2)],
        includeTest: false,
        secretRef: sub(3, true).secretRef,
      },
    ]);
    expect(findSecretKeys(config)).toEqual([]);
  });

  it('REQ-ARC-006 WP-811 AC6 none, or none active, keep the checksum of a config without them', () => {
    const none = assembleConfig(T, rows(), clock());
    expect(none.webhooks).toEqual([]);
    const inactive = assembleConfig(T, rows(), clock(), { webhooks: [sub(2, false)] });
    expect(inactive.checksum).toBe(none.checksum);
    const some = assembleConfig(T, rows(), clock(), { webhooks: [sub(1, true)] });
    expect(some.checksum).not.toBe(none.checksum);
  });
});

describe('CR-032 acknowledgement deadline fallback', () => {
  const withEmpty = (): ConfigRows => {
    const r = rows();
    r.partners = r.partners.map((p) => (p.code === 'SELF' ? { ...p, ackSlaMinutes: null } : p));
    return r;
  };
  const minutes = (c: CompiledConfig) =>
    Object.fromEntries(c.partners.map((p) => [p.code, p.ackSlaMinutes]));

  it('REQ-ACK-004 REQ-ARC-006 WP-317 AC2 the partner number wins, else the tenant default, else 1440', () => {
    expect(minutes(assembleConfig(T, withEmpty(), clock(), { defaultAckSlaMinutes: 45 }))).toEqual({
      RETAILCO: 120,
      SELF: 45,
    });
    expect(minutes(assembleConfig(T, withEmpty(), clock(), {}))).toEqual({
      RETAILCO: 120,
      SELF: 1440,
    });
    expect(minutes(assembleConfig(T, withEmpty(), clock()))).toEqual({ RETAILCO: 120, SELF: 1440 });
  });

  it('REQ-ARC-006 WP-317 AC2 a changed tenant default changes the checksum', () => {
    const a = assembleConfig(T, withEmpty(), clock(), { defaultAckSlaMinutes: 45 });
    const b = assembleConfig(T, withEmpty(), clock(), { defaultAckSlaMinutes: 90 });
    expect(b.checksum).not.toBe(a.checksum);
    // With every partner holding its own number, the default plays no part.
    const c = assembleConfig(T, rows(), clock(), { defaultAckSlaMinutes: 45 });
    const d = assembleConfig(T, rows(), clock(), { defaultAckSlaMinutes: 90 });
    expect(d.checksum).toBe(c.checksum);
  });
});

describe('WP-012 assembleConfig', () => {
  it('REQ-ARC-006 WP-012 AC1 the same rows in any order give byte-identical JSON and the same checksum', () => {
    const a = assembleConfig(T, rows(), clock());
    const b = assembleConfig(T, reversed(rows()), clock());
    expect(canonicalJson(b)).toBe(canonicalJson(a));
    expect(b.checksum).toBe(a.checksum);
    expect(a.checksum).toBe(configChecksum(a));
    expect(a.version).toBe(0);
    expect(a.builtAt).toBe('2026-12-21T12:00:00.000Z');
  });

  it('REQ-ARC-006 WP-012 arrays are sorted by stable keys', () => {
    const c = assembleConfig(T, reversed(rows()), clock());
    expect(c.partners.map((p) => p.code)).toEqual(['RETAILCO', 'SELF']);
    expect(c.partners[0]?.identifiers.map((i) => i.standard)).toEqual(['edifact', 'x12']);
    expect(c.routes[0]?.inbound.map((l) => l.seq)).toEqual([1, 2]);
    expect(c.routes[0]?.outbound.map((l) => l.seq)).toEqual([1, 2]);
    expect(c.grammars.map((g) => g.id)).toEqual([id(40), id(41)]);
    expect(c.mappingBundles.map((b) => b.version)).toEqual([1, 3]);
    expect(Object.keys(c.codeLists[0]?.entries ?? {})).toEqual(['KGM', 'PCE']);
    expect(c.channels.map((ch) => ch.code)).toEqual(['HTTP-OUT', 'SFTP-IN']);
  });

  it('REQ-SCR-010 WP-012 AC5 rules resolve to the pinned version when pinned and the latest published otherwise', () => {
    const c = assembleConfig(T, rows(), clock());
    const byId = new Map(c.translationRules.map((r) => [r.id, r.mappingVersionId]));
    expect(byId.get(id(61))).toBe(id(51));
    expect(byId.get(id(60))).toBe(id(53));
    expect(c.mappingBundles.map((b) => b.mappingVersionId).sort()).toEqual([id(51), id(53)]);
    expect(c.mappingBundles.find((b) => b.version === 1)).toMatchObject({
      code: 'ORD',
      compiledJs: 'js 1',
      sourceMap: 'map 1',
      sdkVersion: '1.0.0',
      sourceHash: 'h1',
    });
    expect(c.mappingBundles.find((b) => b.version === 3)).not.toHaveProperty('sourceMap');
  });

  it('REQ-SCR-010 WP-012 AC5 a rule pinned to a version that is not published fails with CONFIG_INVALID', () => {
    const r = rows();
    const [pinned] = r.rules;
    if (pinned) pinned.pinnedVersionId = id(59); // a draft: the reader never returns it
    expect(spurError(() => assembleConfig(T, r, clock())).code).toBe('CONFIG_INVALID');
  });

  it('REQ-SCR-010 WP-012 AC5 a rule whose mapping has no published version fails with CONFIG_INVALID', () => {
    const r = rows();
    expect(spurError(() => resolveRuleVersions(r.rules, [])).code).toBe('CONFIG_INVALID');
  });

  it("REQ-SCR-010 WP-012 AC5 a rule pinned to another mapping's version fails with CONFIG_INVALID", () => {
    const r = rows();
    const other = {
      ...r.publishedVersions[0],
      id: id(58),
      mappingId: id(57),
    } as ConfigRows['publishedVersions'][number];
    const [pinned] = r.rules;
    if (pinned) pinned.pinnedVersionId = id(58);
    expect(
      spurError(() => resolveRuleVersions(r.rules, [...r.publishedVersions, other])).code,
    ).toBe('CONFIG_INVALID');
  });

  it('WP-012 a published version without compiled JavaScript fails with CONFIG_INVALID', () => {
    const r = rows();
    for (const v of r.publishedVersions) v.compiledJs = null;
    expect(spurError(() => assembleConfig(T, r, clock())).code).toBe('CONFIG_INVALID');
  });

  it('REQ-DB-006 WP-012 AC6 channels carry secretRef only and the snapshot has no secret-named key', () => {
    const c = assembleConfig(T, rows(), clock());
    expect(c.channels.find((ch) => ch.code === 'SFTP-IN')?.secretRef).toBe('channel/sftp-in');
    expect(c.channels.find((ch) => ch.code === 'HTTP-OUT')).not.toHaveProperty('secretRef');
    expect(findSecretKeys(c)).toEqual([]);
  });

  it('REQ-DB-006 WP-012 AC6 a secret-named key in channel settings fails the compile', () => {
    const r = rows();
    const [ch] = r.channels;
    if (ch) ch.settings = { host: 'h', password: 'hunter2' };
    const error = spurError(() => assembleConfig(T, r, clock()));
    expect(error.code).toBe('CONFIG_INVALID');
    expect(JSON.stringify(error.details)).not.toContain('hunter2');
  });

  it('REQ-DB-001 WP-012 AC7 a row of another tenant reaching the compiler fails with INTERNAL', () => {
    const r = rows();
    r.codeLists.push({
      ...(r.codeLists[0] as ConfigRows['codeLists'][number]),
      id: id(71),
      tenantId: OTHER,
    });
    const error = spurError(() => assembleConfig(T, r, clock()));
    expect(error.code).toBe('INTERNAL');
    expect(error.details).toEqual({ tables: ['codeLists'] });
  });

  it('REQ-DB-001 WP-012 shared grammars (no tenant) are kept and carry no tenantId', () => {
    const c = assembleConfig(T, rows(), clock());
    expect(c.grammars.find((g) => g.id === id(40))).not.toHaveProperty('tenantId');
    expect(c.grammars.find((g) => g.id === id(41))?.tenantId).toBe(T);
  });

  it('REQ-ARC-006 WP-012 group memberships list active partners only', () => {
    const c = assembleConfig(T, rows(), clock());
    expect(c.partnerGroups[0]?.partnerIds).toEqual([id(2)]);
    expect(c.partners.find((p) => p.code === 'RETAILCO')?.groupIds).toEqual([id(20)]);
    expect(c.partners.find((p) => p.code === 'SELF')?.groupIds).toEqual([]);
  });

  it('REQ-ARC-006 WP-012 legs: auto editype and null columns become absent properties', () => {
    const c = assembleConfig(T, rows(), clock());
    const [fixed, auto] = c.routes[0]?.inbound ?? [];
    expect(auto).toEqual({ id: id(92), channelId: id(80), unknownPartnerPolicy: 'error', seq: 2 });
    expect(fixed).toMatchObject({ editype: 'edifact', fixedFromPartnerId: id(2) });
    const [first, second] = c.routes[0]?.outbound ?? [];
    expect(first?.testIndicator).toBe(false);
    expect(second).not.toHaveProperty('testIndicator');
    expect(second).not.toHaveProperty('editype');
    expect(second?.envelopeProfileId).toBe(id(30));
  });

  it('REQ-CON-003 WP-012 an unknown editype fails validation', () => {
    const r = rows();
    const [leg] = r.inbound;
    if (leg) leg.editype = 'fax';
    expect(spurError(() => assembleConfig(T, r, clock())).code).toBe('CONFIG_INVALID');
  });
});

/** Every partner, channel, group and envelope profile id the snapshot references but lacks. */
function danglingIds(c: CompiledConfig): string[] {
  const has = new Set([
    ...c.partners.map((p) => p.id),
    ...c.channels.map((ch) => ch.id),
    ...c.partnerGroups.map((g) => g.id),
    ...c.envelopeProfiles.map((e) => e.id),
  ]);
  const refs = [
    ...c.routes.flatMap((r) => [
      ...r.inbound.flatMap((l) => [l.channelId, l.fixedFromPartnerId, l.fixedToPartnerId]),
      ...r.outbound.flatMap((l) => [l.channelId, l.toPartnerId, l.toGroupId, l.envelopeProfileId]),
    ]),
    ...c.translationRules.flatMap((r) => [
      r.fromPartnerId,
      r.toPartnerId,
      r.fromGroupId,
      r.toGroupId,
    ]),
    ...c.envelopeProfiles.map((e) => e.partnerId),
    ...c.partners.flatMap((p) => p.groupIds),
    ...c.partnerGroups.flatMap((g) => g.partnerIds),
  ];
  return refs.filter((ref): ref is string => ref !== undefined && !has.has(ref));
}

describe('WP-012 references to left-out rows (SPEC-Q-028)', () => {
  it('REQ-ARC-006 WP-012 the full fixture has no dangling reference', () => {
    expect(danglingIds(assembleConfig(T, rows(), clock()))).toEqual([]);
  });

  it('REQ-ARC-006 WP-012 inbound legs on an inactive channel are dropped', () => {
    const r = rows();
    r.channels = r.channels.filter((ch) => ch.id !== id(80));
    const c = assembleConfig(T, r, clock());
    expect(c.routes[0]?.inbound).toEqual([]);
    expect(c.routes[0]?.outbound.map((l) => l.id)).toEqual([id(93), id(94)]);
    expect(danglingIds(c)).toEqual([]);
  });

  it('REQ-ARC-006 WP-012 outbound legs to an inactive channel are dropped', () => {
    const r = rows();
    r.channels = r.channels.filter((ch) => ch.id !== id(81));
    const c = assembleConfig(T, r, clock());
    expect(c.routes[0]?.outbound).toEqual([]);
    expect(c.routes[0]?.inbound.map((l) => l.id)).toEqual([id(91), id(92)]);
    expect(danglingIds(c)).toEqual([]);
  });

  it('REQ-ARC-006 WP-012 legs, rules and envelope profiles that reference an inactive partner are dropped', () => {
    const r = rows();
    r.partners = r.partners.filter((p) => p.id !== id(2));
    const c = assembleConfig(T, r, clock());
    // Inbound leg 91 has fixed partner 2; outbound leg 93 goes to partner 2; outbound leg 94
    // uses envelope profile 30 of partner 2; rule 61 is scoped to partner 2.
    expect(c.routes[0]?.inbound.map((l) => l.id)).toEqual([id(92)]);
    expect(c.routes[0]?.outbound).toEqual([]);
    expect(c.envelopeProfiles.map((e) => e.id)).toEqual([id(31)]);
    expect(c.translationRules.map((t) => t.id)).toEqual([id(60)]);
    expect(c.mappingBundles.map((b) => b.mappingVersionId)).toEqual([id(53)]);
    expect(danglingIds(c)).toEqual([]);
  });

  it('REQ-SCR-010 WP-012 a dropped rule does not fail the compile for its mapping version', () => {
    const r = rows();
    r.partners = r.partners.filter((p) => p.id !== id(2));
    const [pinned] = r.rules;
    if (pinned) pinned.pinnedVersionId = id(59); // rule 61, scoped to the inactive partner
    expect(assembleConfig(T, r, clock()).translationRules.map((t) => t.id)).toEqual([id(60)]);
  });

  it('REQ-ARC-006 WP-012 a rule or leg to an inactive destination partner is dropped', () => {
    const r = rows();
    const [pinned] = r.rules;
    if (pinned) pinned.toPartnerId = id(3);
    const [leg] = r.inbound;
    if (leg) leg.fixedToPartnerId = id(3);
    const kept = dropDanglingReferences(r);
    expect(kept.rules.map((t) => t.id)).toEqual([id(60)]);
    expect(kept.inbound.map((l) => l.id)).toEqual([id(91)]);
  });

  it('WP-012 a reference to a partner group that is missing fails with CONFIG_INVALID', () => {
    const r = rows();
    const [, leg] = r.outbound;
    if (leg) leg.toGroupId = id(21);
    const error = spurError(() => assembleConfig(T, r, clock()));
    expect(error.code).toBe('CONFIG_INVALID');
    expect(error.details).toEqual({ tables: ['outbound'] });
    const s = rows();
    s.groups = [];
    expect(spurError(() => assembleConfig(T, s, clock())).details).toEqual({
      tables: ['groupMembers', 'outbound', 'rules'],
    });
  });
});

describe('WP-012 test indicator (SPEC-Q-027)', () => {
  it('WP-012 known spellings map to booleans and null to absent', () => {
    expect(parseTestIndicator(null, 'l')).toBeUndefined();
    for (const v of ['true', 'T', 'test', '1', ' TRUE '])
      expect(parseTestIndicator(v, 'l')).toBe(true);
    for (const v of ['false', 'F', 'P', 'production', '0'])
      expect(parseTestIndicator(v, 'l')).toBe(false);
  });

  it('WP-012 any other value fails with CONFIG_INVALID', () => {
    expect(spurError(() => parseTestIndicator('maybe', 'l')).code).toBe('CONFIG_INVALID');
  });
});

describe('WP-318 hook references in the snapshot (SPEC-Q-385, SPEC-Q-386)', () => {
  /** A mapping `code` with versions 1..n published, ids from `base`. */
  const hookMapping = (base: number, code: string, versions: number[]) => ({
    mapping: {
      ...rows().mappings[0],
      id: id(base),
      code,
      currentVersionId: null,
    } as ConfigRows['mappings'][number],
    versions: versions.map((v): ConfigRows['publishedVersions'][number] => ({
      ...(rows().publishedVersions[0] as ConfigRows['publishedVersions'][number]),
      id: id(base + v),
      mappingId: id(base),
      version: v,
      compiledJs: `hook ${code} ${v}`,
    })),
  });

  /** Rows whose outbound channel, route and profile name hooks H1, H2 and H3, and ORD. */
  function withHooks(): ConfigRows {
    const r = rows();
    const hooks = [
      hookMapping(0x100, 'H1', [1, 2]),
      hookMapping(0x110, 'H2', [1]),
      hookMapping(0x120, 'H3', [1, 2, 3]),
    ];
    r.mappings.push(...hooks.map((h) => h.mapping));
    r.publishedVersions.push(...hooks.flatMap((h) => h.versions));
    r.channels = r.channels.map((c) =>
      c.direction === 'out' ? { ...c, settings: { filenameHook: { mapping: 'H1' } } } : c,
    );
    r.routes = r.routes.map((route) => ({
      ...route,
      settings: {
        outboundLegFilters: [
          { seq: 2, hook: { mapping: 'H2' } },
          // ORD is pinned by rule 61 at version 1 and resolved to 3 by rule 60.
          { seq: 1, hook: { mapping: 'ORD' } },
        ],
      },
    }));
    r.envelopeProfiles = r.envelopeProfiles.map((e) =>
      e.editype === 'x12'
        ? { ...e, settings: { editype: 'x12', overrideHook: { mapping: 'H3' } } }
        : e,
    );
    return r;
  }

  const bundles = (c: CompiledConfig) => c.mappingBundles.map((b) => `${b.code}@${b.version}`);

  it('REQ-ARC-006 REQ-SCR-010 Q-385 AC7 the snapshot holds the latest published version of each hook', () => {
    const c = assembleConfig(T, withHooks(), clock());
    expect(bundles(c)).toEqual(['H1@2', 'H2@1', 'H3@3', 'ORD@1', 'ORD@3']);
    expect(c.mappingBundles.find((b) => b.code === 'H3')).toMatchObject({
      mappingId: id(0x120),
      mappingVersionId: id(0x123),
      compiledJs: 'hook H3 3',
    });
    expect(c.channels.find((ch) => ch.code === 'HTTP-OUT')?.settings).toEqual({
      filenameHook: { mapping: 'H1' },
    });
  });

  it('REQ-SCR-010 Q-385 AC7 a hook mapping pinned at an older version by a rule appears once per version', () => {
    const r = withHooks();
    r.channels = r.channels.map((c) =>
      c.direction === 'out' ? { ...c, settings: { filenameHook: { mapping: 'ORD' } } } : c,
    );
    // ORD@3 is named by rule 60, a leg filter and the channel; ORD@1 by rule 61.
    expect(bundles(assembleConfig(T, r, clock()))).toEqual(['H2@1', 'H3@3', 'ORD@1', 'ORD@3']);
  });

  it('REQ-ARC-006 Q-385 AC8 a hook naming an unknown code is CONFIG_INVALID naming entity, setting and code', () => {
    const r = withHooks();
    r.mappings = r.mappings.filter((m) => m.code !== 'H1');
    const error = spurError(() => assembleConfig(T, r, clock()));
    expect(error.code).toBe('CONFIG_INVALID');
    expect(error.message).toBe(
      'Channel HTTP-OUT setting filenameHook names mapping H1, which does not exist',
    );
    expect(error.details).toEqual({
      entity: 'channel',
      id: id(81),
      code: 'HTTP-OUT',
      setting: 'filenameHook',
      mapping: 'H1',
    });
  });

  it('REQ-ARC-006 Q-385 AC8 a hook naming a mapping with only a draft is CONFIG_INVALID', () => {
    const r = withHooks();
    r.publishedVersions = r.publishedVersions.filter((v) => v.mappingId !== id(0x120));
    const error = spurError(() => assembleConfig(T, r, clock()));
    expect(error.code).toBe('CONFIG_INVALID');
    expect(error.message).toBe(
      `Envelope profile ${id(30)} setting overrideHook names mapping H3, which has no published version`,
    );
    expect(error.details).toMatchObject({ entity: 'envelopeProfile', id: id(30), mapping: 'H3' });

    const leg = withHooks();
    leg.publishedVersions = leg.publishedVersions.filter((v) => v.mappingId !== id(0x110));
    expect(spurError(() => assembleConfig(T, leg, clock())).details).toEqual({
      entity: 'route',
      id: id(90),
      code: 'ORDERS',
      setting: 'outboundLegFilters[seq=2].hook',
      mapping: 'H2',
    });
  });

  it('REQ-ARC-006 Q-386 AC8 a leg filter seq the route lacks is CONFIG_INVALID naming route and seq', () => {
    const r = withHooks();
    r.routes = r.routes.map((route) => ({
      ...route,
      settings: { outboundLegFilters: [{ seq: 7, hook: { mapping: 'H2' } }] },
    }));
    const error = spurError(() => assembleConfig(T, r, clock()));
    expect(error.code).toBe('CONFIG_INVALID');
    expect(error.message).toBe(
      'Route ORDERS setting outboundLegFilters names outbound leg 7, which the route does not have',
    );
    expect(error.details).toEqual({
      entity: 'route',
      id: id(90),
      code: 'ORDERS',
      setting: 'outboundLegFilters',
      seq: 7,
    });
  });

  it('REQ-ARC-006 Q-386 AC8 a leg dropped for an inactive channel still counts as a leg of the route', () => {
    const r = withHooks();
    // Leg seq 2 goes to channel 81; with the channel inactive (not read), the leg is dropped.
    r.channels = r.channels.filter((c) => c.id !== id(81));
    r.inbound = [];
    const c = assembleConfig(T, r, clock());
    expect(c.routes[0]?.outbound).toEqual([]);
    expect(bundles(c)).toContain('H2@1');
    // The inactive channel's own hook is not checked: H1 is not in the snapshot.
    expect(bundles(c)).not.toContain('H1@2');
  });

  it('REQ-ARC-006 CR-030 AC8 a hook on an inbound channel is not collected', () => {
    const r = rows();
    r.channels = r.channels.map((c) =>
      c.direction === 'in' ? { ...c, settings: { filenameHook: { mapping: 'MISSING' } } } : c,
    );
    expect(() => assembleConfig(T, r, clock())).not.toThrow();
  });

  it('REQ-ARC-006 Q-385 a malformed stored reference is CONFIG_INVALID', () => {
    const r = withHooks();
    r.channels = r.channels.map((c) =>
      c.direction === 'out' ? { ...c, settings: { filenameHook: { mapping: '' } } } : c,
    );
    const error = spurError(() => assembleConfig(T, r, clock()));
    expect(error.code).toBe('CONFIG_INVALID');
    expect(error.message).toBe(
      'Channel HTTP-OUT setting filenameHook is not a valid hook reference',
    );
  });

  it('REQ-ARC-006 WP-012 AC9 the same configuration with hooks gives the same checksum', () => {
    const a = assembleConfig(T, withHooks(), clock());
    const b = assembleConfig(T, reversed(withHooks()), clock());
    expect(canonicalJson(b)).toBe(canonicalJson(a));
    expect(b.checksum).toBe(a.checksum);
    expect(a.checksum).not.toBe(assembleConfig(T, rows(), clock()).checksum);
  });

  it('Q-385 hookMappingCodes lists the codes outbound channels, routes and profiles name', () => {
    expect(hookMappingCodes(withHooks())).toEqual(['H1', 'H2', 'H3', 'ORD']);
    expect(hookMappingCodes(rows())).toEqual([]);
  });
});
