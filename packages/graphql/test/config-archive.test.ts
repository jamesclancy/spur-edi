import type { Role } from '@spur/domain';
import { describe, expect, it } from 'vitest';
import { CONFIG_KINDS, isoOrNull, withArchivedAt } from '../src/archive.ts';
import { createMockWorld, FIXTURE_IDS as I } from '../src/mocks/fixtures.ts';
import type { RuleRec, World } from '../src/records.ts';
import { createStubContext, fixedClock, STUB_PRINCIPAL } from '../src/stub-context.ts';
import { run } from './helpers.ts';

// WP-822 (CR-087, REQ-API-012) over the mock sources and the schema; the Postgres source, the
// snapshot and bundles are covered by apps/api/test/config-archive.int.test.ts.

const [acme, globex] = I.tenant as unknown as [string, string];
const [, globexPartner, initech, spare] = I.partner as unknown as [string, string, string, string];

const as = (
  role: Role | null,
  world: World = createMockWorld(),
  tenantId = acme,
  partnerScope?: string[],
) =>
  createStubContext(world, fixedClock(), {
    ...STUB_PRINCIPAL,
    tenantId,
    role,
    ...(partnerScope === undefined ? {} : { partnerScope }),
  });

const PAYLOAD =
  '{ kind id archivedAt errors { field code message } usages { kind id code name archived } }';
const ARCHIVE = `mutation ($k: ConfigKind!, $id: ID!) { archiveConfigItem(kind: $k, id: $id) ${PAYLOAD} }`;
const RESTORE = `mutation ($k: ConfigKind!, $id: ID!) { restoreConfigItem(kind: $k, id: $id) ${PAYLOAD} }`;
const USAGES = `query ($k: ConfigKind!, $id: ID!) { usages(kind: $k, id: $id) { kind id code name archived } }`;

const codes = (r: { errors?: readonly { extensions?: { code?: unknown } }[] }) =>
  r.errors?.map((e) => e.extensions?.code);

describe('WP-822 AC1 REQ-API-012 archive refuses while an active item refers to the target (mock)', () => {
  it('WP-822 AC1 REQ-API-012 a channel on an active route leg answers IN_USE, then archives after the route', async () => {
    const world = createMockWorld();
    const ctx = as('developer', world);
    const refused = await run(ARCHIVE, { k: 'CHANNEL', id: I.channel[0] }, ctx);
    expect(refused.errors).toBeUndefined();
    expect(refused.data?.archiveConfigItem).toMatchObject({
      archivedAt: null,
      errors: [{ code: 'IN_USE', field: ['id'] }],
      usages: [{ kind: 'ROUTE', id: I.route[0], code: 'GLOBEX-ORDERS', archived: false }],
    });
    const route = await run(ARCHIVE, { k: 'ROUTE', id: I.route[0] }, as('developer', world));
    expect(route.data?.archiveConfigItem.errors).toEqual([]);
    expect(world.data[acme]?.routes[0]).toMatchObject({ active: false });
    const done = await run(ARCHIVE, { k: 'CHANNEL', id: I.channel[0] }, as('developer', world));
    expect(done.data?.archiveConfigItem).toMatchObject({
      errors: [],
      archivedAt: expect.stringMatching(/Z$/),
      usages: [{ id: I.route[0], archived: true }],
    });
    // Twice changes nothing and writes no second audit entry.
    const audits = world.data[acme]?.auditEvents.length;
    const again = await run(ARCHIVE, { k: 'CHANNEL', id: I.channel[0] }, as('developer', world));
    expect(again.data?.archiveConfigItem.errors).toEqual([]);
    expect(world.data[acme]?.auditEvents.length).toBe(audits);
  });
});

describe('WP-822 AC2 REQ-API-012 archived items leave lists unless includeArchived (mock)', () => {
  it('WP-822 AC2 REQ-API-012 every list and Partner.envelopeProfiles leaves archived items out by default', async () => {
    const world = createMockWorld();
    const data = world.data[acme];
    if (data === undefined) throw new Error('no fixture tenant');
    const at = '2026-12-01T00:00:00.000Z';
    for (const list of [
      data.channels,
      data.routes,
      data.rules,
      data.partners,
      data.partnerGroups,
      data.envelopeProfiles,
      data.grammars,
      data.mappings,
      data.codeLists,
    ] as { archivedAt?: string | null }[][]) {
      for (const item of list) item.archivedAt = at;
    }
    const query = `query ($f: Boolean) {
      channels(includeArchived: $f) { id archivedAt }
      routes(includeArchived: $f) { id archivedAt }
      translationRules(includeArchived: $f) { id archivedAt }
      partners(includeArchived: $f) { edges { node { id archivedAt } } }
      partnerGroups(includeArchived: $f) { edges { node { id archivedAt } } }
      partner(id: "${globexPartner}") { archivedAt envelopeProfiles(includeArchived: $f) { id archivedAt } }
      grammars(includeArchived: $f) { id archivedAt }
      mappings(includeArchived: $f) { id archivedAt }
      codeLists(includeArchived: $f) { id archivedAt }
    }`;
    const hidden = await run(query, { f: false }, as('viewer', world));
    expect(hidden.errors).toBeUndefined();
    expect(hidden.data).toEqual({
      channels: [],
      routes: [],
      translationRules: [],
      partners: { edges: [] },
      partnerGroups: { edges: [] },
      partner: { archivedAt: at, envelopeProfiles: [] },
      grammars: [],
      mappings: [],
      codeLists: [],
    });
    const shown = await run(query, { f: true }, as('viewer', world));
    expect(shown.data?.channels).toHaveLength(data.channels.length);
    expect(shown.data?.partners.edges).toHaveLength(data.partners.length);
    expect(shown.data?.partnerGroups.edges).toHaveLength(data.partnerGroups.length);
    expect(shown.data?.partner.envelopeProfiles).toEqual([
      { id: I.envelopeProfile[0], archivedAt: at },
    ]);
    expect(shown.data?.codeLists[0].archivedAt).toBe(at);
  });

  it('WP-822 AC2 REQ-API-012 an artifact naming an archived route and channel still resolves them', async () => {
    const world = createMockWorld();
    const at = '2026-12-01T00:00:00.000Z';
    for (const r of world.data[acme]?.routes ?? []) r.archivedAt = at;
    for (const c of world.data[acme]?.channels ?? []) c.archivedAt = at;
    const r = await run(
      `{ artifact(id: "${I.artifact[0]}") { route { id archivedAt } channel { id archivedAt } } }`,
      {},
      as('viewer', world),
    );
    expect(r.errors).toBeUndefined();
    expect(r.data?.artifact).toEqual({
      route: { id: I.route[0], archivedAt: at },
      channel: { id: I.channel[0], archivedAt: at },
    });
  });
});

describe('WP-822 AC3 REQ-PRT-010 restore re-runs the uniqueness and tie checks (mock)', () => {
  it('WP-822 AC3 REQ-PRT-010 a rule that would tie with an active rule answers CONFLICT and stays archived', async () => {
    const world = createMockWorld();
    const rules = world.data[acme]?.rules as RuleRec[];
    const twin: RuleRec = {
      ...(rules[1] as RuleRec),
      id: '01940000-0000-7000-8000-0000000082a1',
      active: false,
      archivedAt: '2026-12-01T00:00:00.000Z',
    };
    rules.push(twin);
    const r = await run(RESTORE, { k: 'TRANSLATION_RULE', id: twin.id }, as('developer', world));
    expect(r.data?.restoreConfigItem).toMatchObject({
      archivedAt: '2026-12-01T00:00:00.000Z',
      errors: [{ code: 'CONFLICT', field: ['id'] }],
    });
    expect(twin.archivedAt).not.toBeNull();
    expect(
      (await run(ARCHIVE, { k: 'TRANSLATION_RULE', id: I.rule[1] }, as('developer', world))).data
        ?.archiveConfigItem.errors,
    ).toEqual([]);
    const ok = await run(RESTORE, { k: 'TRANSLATION_RULE', id: twin.id }, as('developer', world));
    expect(ok.data?.restoreConfigItem).toMatchObject({ errors: [], archivedAt: null });
    expect(twin.active).toBe(false);
  });

  it('WP-822 AC3 REQ-API-012 a code an unarchived item holds, or an unarchived grammar of the type, refuses the restore', async () => {
    const world = createMockWorld();
    const data = world.data[acme];
    if (data === undefined) throw new Error('no fixture tenant');
    const channel = data.channels[1];
    if (channel === undefined) throw new Error('no fixture channel');
    data.channels.push({
      ...channel,
      id: '01940000-0000-7000-8000-0000000082b1',
      archivedAt: '2026-12-01T00:00:00.000Z',
    });
    const r = await run(
      RESTORE,
      { k: 'CHANNEL', id: '01940000-0000-7000-8000-0000000082b1' },
      as('developer', world),
    );
    expect(r.data?.restoreConfigItem.errors).toEqual([
      expect.objectContaining({ code: 'CONFLICT' }),
    ]);
    const grammar = data.grammars[1];
    if (grammar === undefined) throw new Error('no fixture grammar');
    data.grammars.push({
      ...grammar,
      id: '01940000-0000-7000-8000-0000000082b2',
      version: 9,
      archivedAt: '2026-12-01T00:00:00.000Z',
    });
    const g = await run(
      RESTORE,
      { k: 'GRAMMAR', id: '01940000-0000-7000-8000-0000000082b2' },
      as('developer', world),
    );
    expect(g.data?.restoreConfigItem.errors).toEqual([
      expect.objectContaining({ code: 'CONFLICT' }),
    ]);
    // Restoring an unarchived item changes nothing.
    const noop = await run(RESTORE, { k: 'CODE_LIST', id: I.codeList[0] }, as('developer', world));
    expect(noop.data?.restoreConfigItem).toMatchObject({ errors: [], archivedAt: null });
  });
});

describe('WP-822 AC4 REQ-API-008 every archive and restore is audited (mock)', () => {
  it('WP-822 AC4 REQ-API-008 archive and restore write one audit entry each with the state before and after', async () => {
    const world = createMockWorld();
    const events = () => world.data[acme]?.auditEvents ?? [];
    const n = events().length;
    await run(ARCHIVE, { k: 'CHANNEL', id: I.channel[1] }, as('developer', world));
    expect(events()).toHaveLength(n + 1);
    expect(events().at(-1)).toMatchObject({
      action: 'archiveConfigItem',
      entityType: 'channel',
      entityId: I.channel[1],
      before: { archivedAt: null, active: true },
      after: { archivedAt: expect.any(String), active: false },
    });
    await run(RESTORE, { k: 'CHANNEL', id: I.channel[1] }, as('developer', world));
    expect(events()).toHaveLength(n + 2);
    expect(events().at(-1)).toMatchObject({
      action: 'restoreConfigItem',
      before: { archivedAt: expect.any(String), active: false },
      after: { archivedAt: null, active: false },
    });
    await run(ARCHIVE, { k: 'CODE_LIST', id: I.codeList[0] }, as('developer', world));
    expect(events().at(-1)).toMatchObject({
      entityType: 'code_list',
      before: { archivedAt: null },
    });
    expect(events().at(-1)?.before).not.toHaveProperty('active');
  });
});

describe('WP-822 AC5 REQ-SEC-001 REQ-SEC-015 section 15 who may archive (mock)', () => {
  it('WP-822 AC5 section 15 Viewer and Operator get FORBIDDEN; Developer and Admin may', async () => {
    for (const role of ['viewer', 'operator'] as const) {
      const world = createMockWorld();
      for (const doc of [ARCHIVE, RESTORE]) {
        const r = await run(doc, { k: 'CHANNEL', id: I.channel[1] }, as(role, world));
        expect(codes(r)).toEqual(['FORBIDDEN']);
      }
      expect(world.data[acme]?.channels[1]?.archivedAt ?? null).toBeNull();
    }
    for (const role of ['developer', 'admin'] as const) {
      const r = await run(ARCHIVE, { k: 'CHANNEL', id: I.channel[1] }, as(role));
      expect(r.data?.archiveConfigItem.errors).toEqual([]);
    }
  });

  it('WP-822 AC5 REQ-SEC-001 another tenant gets NOT_FOUND for every new field', async () => {
    const world = createMockWorld();
    for (const doc of [ARCHIVE, RESTORE, USAGES]) {
      const r = await run(doc, { k: 'CHANNEL', id: I.channel[1] }, as('admin', world, globex));
      expect(codes(r)).toEqual(['NOT_FOUND']);
    }
    expect(world.data[acme]?.channels[1]?.archivedAt ?? null).toBeNull();
  });

  it('WP-822 AC5 REQ-SEC-015 a partner-scoped member is refused archive, restore and where-used', async () => {
    for (const doc of [ARCHIVE, RESTORE, USAGES]) {
      const r = await run(
        doc,
        { k: 'PARTNER', id: globexPartner },
        as('viewer', createMockWorld(), acme, [globexPartner]),
      );
      expect(codes(r)).toEqual(['FORBIDDEN']);
    }
  });
});

describe('WP-822 AC7 REQ-API-012 usages for every kind (mock)', () => {
  it('WP-822 AC7 REQ-API-012 each kind lists its referrers', async () => {
    const world = createMockWorld();
    const data = world.data[acme];
    if (data === undefined) throw new Error('no fixture tenant');
    // A partner whose acknowledgement leg is the route's outbound leg, and a code list a draft names.
    const ack = data.partners.find((p) => p.id === spare) ?? data.partners[0];
    if (ack === undefined) throw new Error('no fixture partner');
    ack.attributes = {
      acknowledgement: {
        kind: 'x12-997',
        when: 'always',
        outboundLegId: data.routes[0]?.outbound[0]?.id,
      },
    };
    const list = data.codeLists[0];
    const version = data.mappings[1]?.versions[0];
    if (list === undefined || version === undefined) throw new Error('no fixture list or version');
    version.source = `export default (d, ctx) => ctx.lookup("${list.code}", d.x)`;
    const extending = {
      ...(data.grammars[1] as (typeof data.grammars)[number]),
      id: '01940000-0000-7000-8000-0000000082c1',
      messageType: 'ORDCHG',
      extendsId: I.grammar[1],
    };
    data.grammars.push(extending);

    const ask = async (kind: string, id: string) => {
      const r = await run(USAGES, { k: kind, id }, as('viewer', world));
      const rows = (r.data?.usages ?? []) as { kind: string; id: string }[];
      return rows.map((u) => `${u.kind}:${u.id}`);
    };
    const table: [string, string, string[]][] = [
      ['CHANNEL', I.channel[0], [`ROUTE:${I.route[0]}`]],
      ['CHANNEL', I.channel[1], []],
      ['ROUTE', I.route[0], [`PARTNER:${ack.id}`]],
      ['TRANSLATION_RULE', I.rule[0], []],
      [
        'PARTNER',
        globexPartner as string,
        [
          `ROUTE:${I.route[0]}`,
          `TRANSLATION_RULE:${I.rule[1]}`,
          `PARTNER_GROUP:${I.partnerGroup[0]}`,
          `ENVELOPE_PROFILE:${I.envelopeProfile[0]}`,
        ],
      ],
      ['PARTNER', initech as string, [`PARTNER_GROUP:${I.partnerGroup[0]}`]],
      ['PARTNER_GROUP', I.partnerGroup[0], []],
      ['ENVELOPE_PROFILE', I.envelopeProfile[0], [`ROUTE:${I.route[0]}`]],
      [
        'GRAMMAR',
        I.grammar[1],
        [`GRAMMAR:${extending.id}`, `MAPPING:${I.mapping[0]}`, `MAPPING:${I.mapping[1]}`],
      ],
      ['MAPPING', I.mapping[0], [`TRANSLATION_RULE:${I.rule[0]}`, `TRANSLATION_RULE:${I.rule[1]}`]],
      ['CODE_LIST', I.codeList[0], [`MAPPING:${I.mapping[1]}`]],
    ];
    for (const [kind, id, want] of table)
      expect((await ask(kind, id)).sort(), `${kind} ${id}`).toEqual(want.sort());
    expect(new Set(table.map(([k]) => k))).toEqual(new Set(CONFIG_KINDS));
    // A shared grammar pack is not the tenant's to archive.
    expect(
      codes(await run(USAGES, { k: 'GRAMMAR', id: I.grammar[0] }, as('viewer', world))),
    ).toEqual(['NOT_FOUND']);
  });
});

describe('WP-822 archive helpers', () => {
  it('WP-822 REQ-API-012 withArchivedAt leaves out a null archive time and turns a date into ISO', () => {
    expect(withArchivedAt({ id: 'a', archivedAt: null })).toEqual({ id: 'a' });
    expect(withArchivedAt({ id: 'a', archivedAt: new Date('2026-12-01T00:00:00Z') })).toEqual({
      id: 'a',
      archivedAt: '2026-12-01T00:00:00.000Z',
    });
    expect(isoOrNull('2026-12-01T00:00:00Z')).toBe('2026-12-01T00:00:00Z');
    expect(isoOrNull(undefined)).toBeNull();
  });
});
