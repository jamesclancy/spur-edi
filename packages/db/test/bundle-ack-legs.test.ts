import { getTableColumns, type Table } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import * as schema from '../schema/index.ts';
import {
  applyConfigImport,
  type ImportChange,
  parseBundleEntities,
} from '../src/repositories/bundle-import.ts';
import {
  ackLegImage,
  BUNDLE_ENTITY_TYPES,
  type BundleIds,
  createBundlesRepository,
} from '../src/repositories/bundles.ts';
import { withTenant } from '../src/tenant.ts';
import { fakeDb } from './fake-db.ts';

// WP-522b: a partner's acknowledgement leg travels by route code and seq. Export, the import
// checks and the resolve pass against a recording client; apps/api/test/bundles.int.test.ts
// runs them against Postgres.

const T = '01940000-0000-7000-8000-000000000001';
const id = (n: number) => `01940000-0000-7000-8000-${n.toString(16).padStart(12, '0')}`;
const [P1, P2, P3, C1, C2, R1, R2, LEG1, LEG2, LEG_R2, NEW_LEG2] = [
  0x10, 0x11, 0x12, 0x40, 0x41, 0x50, 0x51, 0x52, 0x53, 0x54, 0x99,
].map(id) as [
  string,
  string,
  string,
  string,
  string,
  string,
  string,
  string,
  string,
  string,
  string,
];
const ack = (extra: Record<string, unknown>) => ({
  acknowledgement: { kind: 'x12-997', when: 'always', ...extra },
});

describe('WP-522b ackLegImage', () => {
  const legOf = (legId: string) => (legId === LEG2 ? { route: 'R', seq: 2 } : undefined);

  it('Q-338 REQ-DB-006 replaces the leg id with route code and seq', () => {
    expect(ackLegImage(ack({ outboundLegId: LEG2 }), legOf)).toEqual({
      attributes: ack({ outboundLeg: { route: 'R', seq: 2 } }),
      dangling: false,
    });
  });

  it('Q-338 a leg id that names no leg is left out and reported', () => {
    expect(ackLegImage({ ...ack({ outboundLegId: LEG1 }), x: 1 }, legOf)).toEqual({
      attributes: { ...ack({}), x: 1 },
      dangling: true,
    });
  });

  it('Q-338 attributes without a leg id are exported as they are', () => {
    for (const attributes of [{}, ack({}), null, { acknowledgement: 'odd' }]) {
      expect(ackLegImage(attributes, legOf)).toEqual({ attributes, dangling: false });
    }
  });
});

/** A row as node-postgres returns it in array mode: values in the table's column order. */
function row<T extends Table>(table: T, values: Partial<T['$inferSelect']>, omit: string[] = []) {
  return Object.keys(getTableColumns(table))
    .filter((k) => !omit.includes(k))
    .map((k) => (values as Record<string, unknown>)[k] ?? null);
}

const partnerRow = (pid: string, code: string, attributes: object) =>
  row(schema.partner, {
    id: pid,
    tenantId: T,
    code,
    name: code,
    isSelf: false,
    active: true,
    attributes,
  });
const channelRow = (cid: string, code: string) =>
  row(
    schema.channel,
    {
      id: cid,
      tenantId: T,
      code,
      name: code,
      direction: 'out',
      type: 'sftp',
      settings: {},
      timezone: 'UTC',
      archive: false,
      active: true,
    },
    ['secretRef'],
  );
const routeRow = (rid: string, code: string) =>
  row(schema.route, {
    id: rid,
    tenantId: T,
    code,
    name: code,
    mode: 'translate',
    active: true,
    settings: {},
  });
const legRow = (lid: string, rid: string, cid: string, seq: number) =>
  row(schema.routeOutbound, {
    id: lid,
    tenantId: T,
    routeId: rid,
    channelId: cid,
    mergePolicy: {},
    seq,
  });

/** Answers for readConfig's queries, in its query order. */
const tenantRows = (): unknown[][] => [
  [['acme']],
  [
    partnerRow(P1, 'BUYER', ack({ outboundLegId: LEG2 })),
    partnerRow(P2, 'GONE', ack({ outboundLegId: id(0xdead) })),
    partnerRow(P3, 'PLAIN', {}),
  ],
  [],
  [],
  [],
  [],
  [channelRow(C1, 'SFTP-1'), channelRow(C2, 'SFTP-2'), channelRow(id(0x42), 'UNUSED')],
  [routeRow(R1, 'R'), routeRow(R2, 'OTHER')],
  [],
  [legRow(LEG1, R1, C1, 1), legRow(LEG2, R1, C2, 2), legRow(LEG_R2, R2, C1, 1)],
  [],
  [],
  [],
  [],
  [],
  [],
  [],
  [],
];
const none = {
  partnerIds: [],
  channelIds: [],
  routeIds: [],
  ruleIds: [],
  grammarIds: [],
  mappingIds: [],
  codeListIds: [],
};

describe('WP-522b readConfig', () => {
  it('Q-338 AC2 exports the leg as { route, seq } and lists dangling legs', async () => {
    const { db } = fakeDb(tenantRows());
    const read = await withTenant(db, T, (tx) =>
      createBundlesRepository().readConfig(tx, T, { all: true, ...none }),
    );
    if (!read.ok) throw new Error('expected ok');
    expect(read.entities.partners.map((p) => [p.code, p.attributes])).toEqual([
      ['BUYER', ack({ outboundLeg: { route: 'R', seq: 2 } })],
      ['GONE', ack({})],
      ['PLAIN', {}],
    ]);
    expect(JSON.stringify(read.entities.partners)).not.toContain('outboundLegId');
    expect(read.danglingAckLegs).toEqual(['GONE']);
  });

  it('Q-338 AC6 SPEC-Q-380 a selected partner brings its leg route and that route channels', async () => {
    const { db } = fakeDb(tenantRows());
    const read = await withTenant(db, T, (tx) =>
      createBundlesRepository().readConfig(tx, T, { all: false, ...none, partnerIds: [P1] }),
    );
    if (!read.ok) throw new Error('expected ok');
    expect(read.entities.partners.map((p) => p.code)).toEqual(['BUYER']);
    expect(read.entities.routes.map((r) => r.code)).toEqual(['R']);
    expect(read.entities.channels.map((c) => c.code)).toEqual(['SFTP-1', 'SFTP-2']);
    expect(read.danglingAckLegs).toEqual([]);
  });

  it('Q-338 a selected partner whose leg is dangling or already in scope adds nothing', async () => {
    const { db } = fakeDb(tenantRows());
    const read = await withTenant(db, T, (tx) =>
      createBundlesRepository().readConfig(tx, T, {
        all: false,
        ...none,
        partnerIds: [P1, P2, P3],
        routeIds: [R1],
      }),
    );
    if (!read.ok) throw new Error('expected ok');
    expect(read.entities.routes.map((r) => r.code)).toEqual(['R']);
    expect(read.entities.channels).toEqual([]);
    expect(read.danglingAckLegs).toEqual(['GONE']);
  });
});

const PARTNER = {
  code: 'BUYER',
  name: 'Buyer',
  isSelf: false,
  active: true,
  ackSlaMinutes: null,
  identifiers: [],
};
const bundleWith = (attributes: unknown) => {
  const content = Object.fromEntries(BUNDLE_ENTITY_TYPES.map((t) => [t, []])) as Record<
    (typeof BUNDLE_ENTITY_TYPES)[number],
    unknown
  >;
  content.partners = [{ ...PARTNER, attributes }];
  return content;
};

describe('WP-522b import checks', () => {
  it('Q-338 AC5 a bundle that carries a raw outboundLegId is refused, naming the partner', () => {
    expect(() => parseBundleEntities(bundleWith(ack({ outboundLegId: LEG2 })))).toThrow(
      /partners BUYER names its acknowledgement leg by id/,
    );
  });

  it('Q-338 the leg must be a route code and a positive seq', () => {
    for (const outboundLeg of [{ route: 'R', seq: 0 }, { route: '', seq: 1 }, { route: 'R' }]) {
      expect(() => parseBundleEntities(bundleWith(ack({ outboundLeg })))).toThrow(
        /partners BUYER has an acknowledgement leg that is not/,
      );
    }
    const ok = parseBundleEntities(bundleWith(ack({ outboundLeg: { route: 'R', seq: 2 } })));
    expect(ok.partners[0]?.attributes).toEqual(ack({ outboundLeg: { route: 'R', seq: 2 } }));
  });
});

const ROUTE = {
  code: 'R',
  name: 'R',
  mode: 'translate',
  active: true,
  settings: {},
  inbound: [],
  outbound: [1, 2].map((seq) => ({
    seq,
    channel: 'SFTP-1',
    editype: null,
    messageType: null,
    toPartner: null,
    toGroup: null,
    testIndicator: null,
    envelopeProfile: null,
    mergePolicy: { kind: 'none' },
  })),
};
const change = (
  type: ImportChange['type'],
  code: string,
  action: ImportChange['action'],
  after: Record<string, unknown> | null = null,
): ImportChange => ({ type, code, action, after });

function targetIds(): BundleIds {
  const ids = Object.fromEntries(BUNDLE_ENTITY_TYPES.map((t) => [t, new Map()])) as BundleIds;
  ids.partners.set('BUYER', P1).set('OTHER', P2);
  ids.channels.set('SFTP-1', C1);
  ids.routes.set('R', R1);
  return ids;
}

interface World {
  /** route_outbound rows before the import. */
  before: [string, string, number][];
  /** route_outbound rows after the routes are written. */
  after: [string, string, number][];
  partners: [string, string, unknown][];
}

async function apply(changes: ImportChange[], world: World) {
  let legReads = 0;
  const fake = fakeDb((sql) => {
    if (/^select "id", "route_id", "seq" from "route_outbound"/.test(sql)) {
      return legReads++ === 0 ? world.before : world.after;
    }
    if (/^select "id", "code", "attributes" from "partner"/.test(sql)) return world.partners;
    if (/^select "id", "code" from "route"/.test(sql)) return [[R1, 'R']];
    if (/^select "settings" from "route"/.test(sql)) return [[{}]];
    return [];
  });
  let n = 0;
  const run = () =>
    withTenant(fake.db, T, (tx) =>
      applyConfigImport(tx, T, targetIds(), changes, {
        actorId: id(0xa0),
        now: new Date('2026-12-24T10:00:00Z'),
        newId: () => id(0x1000 + ++n),
      }),
    );
  return { run, ...fake };
}
const partnerUpdates = (statements: { sql: string; params: unknown[] }[]) =>
  statements
    .filter((s) => /^update "partner" set "attributes"/.test(s.sql))
    .map((s) => [s.params[1], JSON.parse(String(s.params[0]))]);

describe('WP-522b applyConfigImport resolves acknowledgement legs', () => {
  it('Q-338 AC1 an imported partner gets the target leg id of route code and seq', async () => {
    const { run, statements } = await apply(
      [
        change('routes', 'R', 'update', ROUTE),
        change('partners', 'BUYER', 'update', {
          ...PARTNER,
          attributes: ack({ outboundLeg: { route: 'R', seq: 2 } }),
        }),
      ],
      {
        before: [],
        after: [
          [id(0x98), R1, 1],
          [NEW_LEG2, R1, 2],
        ],
        partners: [],
      },
    );
    await run();
    // Written first without the leg, then given the leg id once every route exists.
    const write = statements.find((s) => /^update "partner" set "code"/.test(s.sql));
    expect(JSON.stringify(write?.params)).not.toContain('outboundLeg');
    expect(partnerUpdates(statements)).toEqual([[P1, ack({ outboundLegId: NEW_LEG2 })]]);
  });

  it('Q-338 AC4 a route or seq the target lacks after the import is CONFIG_INVALID', async () => {
    for (const outboundLeg of [
      { route: 'X', seq: 2 },
      { route: 'R', seq: 9 },
    ]) {
      const { run } = await apply(
        [
          change('partners', 'BUYER', 'update', {
            ...PARTNER,
            attributes: ack({ outboundLeg }),
          }),
        ],
        { before: [], after: [[LEG2, R1, 2]], partners: [] },
      );
      await expect(run()).rejects.toMatchObject({
        code: 'CONFIG_INVALID',
        message: expect.stringContaining(
          `partners BUYER: the acknowledgement leg names route ${outboundLeg.route} seq ${outboundLeg.seq}`,
        ),
      });
    }
  });

  it('Q-338 AC3 a partner the import does not write is re-pointed when its route is replaced', async () => {
    const { run, statements } = await apply([change('routes', 'R', 'update', ROUTE)], {
      before: [
        [LEG1, R1, 1],
        [LEG2, R1, 2],
      ],
      after: [
        [id(0x98), R1, 1],
        [NEW_LEG2, R1, 2],
      ],
      partners: [
        [P2, 'OTHER', { ...ack({ outboundLegId: LEG2 }), acknowledgesOurFiles: true }],
        [P3, 'ELSEWHERE', ack({ outboundLegId: LEG_R2 })],
        [id(0x13), 'NONE', {}],
      ],
    });
    await run();
    expect(partnerUpdates(statements)).toEqual([
      [P2, { ...ack({ outboundLegId: NEW_LEG2 }), acknowledgesOurFiles: true }],
    ]);
  });

  it('Q-380 WP-522c a lost leg is cleared by the partner update the diff lists', async () => {
    const { run, statements } = await apply(
      [
        change('partners', 'OTHER', 'update', { ...PARTNER, code: 'OTHER', attributes: ack({}) }),
        change('routes', 'R', 'update', ROUTE),
      ],
      {
        before: [[LEG2, R1, 2]],
        after: [[id(0x98), R1, 1]],
        partners: [[P2, 'OTHER', ack({ outboundLegId: LEG2 })]],
      },
    );
    await run();
    const write = statements.find((s) => /^update "partner" set "code"/.test(s.sql));
    expect(JSON.stringify(write?.params)).not.toContain('outboundLeg');
    expect(partnerUpdates(statements)).toEqual([]);
  });

  it('Q-380 SPEC-Q-430 a partner the import deactivates has its lost leg cleared', async () => {
    const { run, statements } = await apply(
      [change('partners', 'OTHER', 'delete'), change('routes', 'R', 'update', ROUTE)],
      {
        before: [[LEG2, R1, 2]],
        after: [[id(0x98), R1, 1]],
        partners: [[P2, 'OTHER', ack({ outboundLegId: LEG2 })]],
      },
    );
    await run();
    expect(partnerUpdates(statements)).toEqual([[P2, ack({})]]);
  });

  it('Q-380 a lost leg of a partner the changes do not list is still refused', async () => {
    const { run } = await apply([change('routes', 'R', 'update', ROUTE)], {
      before: [[LEG2, R1, 2]],
      after: [[id(0x98), R1, 1]],
      partners: [[P2, 'OTHER', ack({ outboundLegId: LEG2 })]],
    });
    await expect(run()).rejects.toMatchObject({
      code: 'CONFIG_INVALID',
      message: expect.stringContaining(
        'partners OTHER: its acknowledgement leg, route R seq 2, is not on route R after the import',
      ),
    });
  });

  it('Q-338 an import that touches no leg reads no route', async () => {
    const { run, sqlOf } = await apply(
      [change('partners', 'BUYER', 'update', { ...PARTNER, attributes: ack({}) })],
      {
        before: [[LEG2, R1, 2]],
        after: [],
        partners: [[P2, 'OTHER', ack({ outboundLegId: LEG2 })]],
      },
    );
    await run();
    expect(sqlOf().filter((s) => /from "route"/.test(s))).toEqual([]);
    expect(sqlOf().filter((s) => /^update "partner" set "attributes"/.test(s))).toEqual([]);
  });
});
