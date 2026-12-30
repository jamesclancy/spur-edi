import { createHash } from 'node:crypto';
import { eq } from 'drizzle-orm';
import {
  channel,
  codeList,
  codeListEntry,
  grammar,
  mapping,
  mappingVersion,
  route,
  routeInbound,
  routeOutbound,
  translationRule,
} from '../schema/index.ts';
import type { Database } from './client.ts';
import { insertValidated } from './jsonb.ts';
import { SEED_IDS, SEED_TIME } from './seed-data.ts';
import { withTenant } from './tenant.ts';

/**
 * The demo route of the development seed (WP-310): a file dropped into the demo inbound folder is
 * received, parsed, translated by the section 10 example mapping, enveloped and written to the demo
 * outbound folder. Seeded only by the dev seed, never by migrations. It lives in tenant acme.
 */

const id = (suffix: number) => `01940000-0000-7000-8000-${suffix.toString(16).padStart(12, '0')}`;

export const DEMO_TENANT = 'acme' as const;

export const DEMO_IDS = {
  tenant: SEED_IDS.tenants.acme,
  channels: { in: id(0x1401), out: id(0x1402) },
  route: id(0x1411),
  inboundLeg: id(0x1412),
  outboundLeg: id(0x1413),
  grammars: { orders: id(0x1421), order: id(0x1422) },
  mapping: id(0x1431),
  mappingVersion: id(0x1432),
  rule: id(0x1441),
} as const;

/** First id of the demo code lists, one per list in `DEMO_CODE_LISTS` order. */
const CODE_LIST_ID_BASE = 0x1451;

export const DEMO_CODES = { route: 'DEMO-ORDERS', in: 'demo-in', out: 'demo-out' } as const;

/**
 * The UN/EDIFACT D.96A code lists the sample ORDERS grammar checks fields against (UNECE code
 * lists, a few codes each, as in the WP-112 fixture). Without them the parse fails with
 * CONFIG_INVALID naming each list.
 */
export const DEMO_CODE_LISTS: Readonly<Record<string, readonly string[]>> = {
  edifact_0081: ['S', 'D'],
  edifact_1001: ['220', '221', '224', '226'],
  edifact_1225: ['1', '5', '7', '9'],
  edifact_1229: ['1', '2', '3'],
  edifact_2005: ['2', '137', '63', '64'],
  edifact_2379: ['102', '203', '718'],
  edifact_3035: ['BY', 'SU', 'DP', 'IV'],
  edifact_3055: ['9', '91', '92'],
  edifact_3227: ['7', '11'],
  edifact_4343: ['AB', 'AC', 'NA'],
  edifact_6063: ['1', '21', '59'],
  edifact_6411: ['PCE', 'KGM', 'MTR'],
  edifact_7143: ['EN', 'IN', 'SA', 'BP'],
};

/**
 * An ORDERS D96A from RetailCo to Acme, with acme's seeded GLNs in UNB so that both partners are
 * known. Drop it into the demo inbound folder.
 */
export const DEMO_SAMPLE_ORDERS =
  "UNB+UNOC:3+4000000000002:14+4000000000001:14+261221:0930+DEMO0001'" +
  "UNH+1+ORDERS:D:96A:UN'BGM+220+PO-DEMO-1+9'DTM+137:20261221:102'" +
  "NAD+BY+4000000000002::9'NAD+SU+4000000000001::9'" +
  "LIN+1++ITEM-0001:EN'QTY+21:48.5'LIN+2++ITEM-0002:EN'QTY+21:12'" +
  "UNS+S'UNT+11+1'UNZ+1+DEMO0001'\n";

/** A grammar document as the grammar packs hold it. */
export interface DemoGrammar {
  editype: string;
  messageType: string;
  version: number;
  body: Record<string, unknown>;
}

/** What the caller builds: the folders and the compiled mapping, which this package cannot. */
export interface DemoRouteInput {
  /** Absolute folders of the two `localdir` channels. */
  inboundFolder: string;
  outboundFolder: string;
  /** The ORDERS D96A source grammar and the acme_order_v1 JSON target grammar. */
  grammars: { orders: DemoGrammar; order: DemoGrammar };
  /** The section 10 example mapping, compiled (WP-201). */
  mapping: {
    source: string;
    compiledJs: string;
    sourceMap: string | null;
    sdkVersion: string;
    sourceHash: string;
  };
}

/** The rows of the demo route, complete so that they can be compiled without a database. */
export interface DemoRouteRows {
  grammars: (typeof grammar.$inferSelect)[];
  codeLists: (typeof codeList.$inferSelect)[];
  codeListEntries: (typeof codeListEntry.$inferSelect)[];
  mapping: typeof mapping.$inferSelect;
  mappingVersion: typeof mappingVersion.$inferSelect;
  rule: typeof translationRule.$inferSelect;
  channels: (typeof channel.$inferSelect)[];
  route: typeof route.$inferSelect;
  inbound: typeof routeInbound.$inferSelect;
  outbound: typeof routeOutbound.$inferSelect;
}

const checksum = (body: unknown): string =>
  createHash('sha256').update(JSON.stringify(body)).digest('hex');

/** The demo route's rows for `input`. Pure: the same input gives the same rows. */
export function demoRouteRows(input: DemoRouteInput): DemoRouteRows {
  const tenantId = DEMO_IDS.tenant;
  const { orders, order } = input.grammars;
  const grammarRow = (rowId: string, g: DemoGrammar): typeof grammar.$inferSelect => ({
    id: rowId,
    tenantId,
    archivedAt: null,
    editype: g.editype,
    messageType: g.messageType,
    version: g.version,
    status: 'published',
    extendsId: null,
    body: g.body,
    checksum: checksum(g.body),
  });
  const localdir = (
    rowId: string,
    code: string,
    direction: 'in' | 'out',
    settings: Record<string, unknown>,
  ): typeof channel.$inferSelect => ({
    id: rowId,
    tenantId,
    archivedAt: null,
    code,
    name: direction === 'in' ? 'Demo inbound folder' : 'Demo outbound folder',
    direction,
    type: 'localdir',
    settings,
    secretRef: null,
    scheduleCron: null,
    timezone: 'UTC',
    filenameTemplate: null,
    archive: false,
    active: true,
  });
  const lists = Object.entries(DEMO_CODE_LISTS).map(([code, values], i) => ({
    code,
    values,
    listId: id(CODE_LIST_ID_BASE + i),
  }));
  return {
    grammars: [
      grammarRow(DEMO_IDS.grammars.orders, orders),
      grammarRow(DEMO_IDS.grammars.order, order),
    ],
    codeLists: lists.map(({ code, listId }) => ({
      id: listId,
      tenantId,
      archivedAt: null,
      code,
      name: `UN/EDIFACT D.96A ${code.slice('edifact_'.length)} (demo subset)`,
      columns: [],
      updatedAt: SEED_TIME,
    })),
    codeListEntries: lists.flatMap(({ listId, values }) =>
      values.map((key) => ({ tenantId, listId, key, values: {} })),
    ),
    mapping: {
      id: DEMO_IDS.mapping,
      tenantId,
      archivedAt: null,
      code: 'DEMO-ORDERS-JSON',
      name: 'Demo: ORDERS D96A to JSON (section 10 example)',
      fromEditype: orders.editype,
      fromMessageType: orders.messageType,
      toEditype: order.editype,
      toMessageType: order.messageType,
      currentVersionId: DEMO_IDS.mappingVersion,
    },
    mappingVersion: {
      id: DEMO_IDS.mappingVersion,
      tenantId,
      mappingId: DEMO_IDS.mapping,
      version: 1,
      ...input.mapping,
      status: 'published',
      notes: 'Development seed',
      createdBy: SEED_IDS.users.developer,
      createdAt: SEED_TIME,
    },
    rule: {
      id: DEMO_IDS.rule,
      tenantId,
      archivedAt: null,
      fromEditype: orders.editype,
      fromMessageType: orders.messageType,
      alt: '',
      fromPartnerId: null,
      fromGroupId: null,
      toPartnerId: null,
      toGroupId: null,
      mappingId: DEMO_IDS.mapping,
      pinnedVersionId: null,
      priority: 0,
      active: true,
    },
    channels: [
      // Delete after receipt: a file left behind would be a duplicate at the next start.
      localdir(DEMO_IDS.channels.in, DEMO_CODES.in, 'in', {
        folder: input.inboundFolder,
        postAction: 'delete',
      }),
      localdir(DEMO_IDS.channels.out, DEMO_CODES.out, 'out', { folder: input.outboundFolder }),
    ],
    route: {
      id: DEMO_IDS.route,
      tenantId,
      archivedAt: null,
      code: DEMO_CODES.route,
      name: 'Demo: folder to folder, ORDERS to JSON',
      mode: 'translate',
      active: true,
      settings: {},
    },
    inbound: {
      id: DEMO_IDS.inboundLeg,
      tenantId,
      routeId: DEMO_IDS.route,
      channelId: DEMO_IDS.channels.in,
      editype: orders.editype,
      messageType: null,
      fixedFromPartnerId: null,
      fixedToPartnerId: null,
      unknownPartnerPolicy: 'error',
      seq: 1,
    },
    outbound: {
      id: DEMO_IDS.outboundLeg,
      tenantId,
      routeId: DEMO_IDS.route,
      channelId: DEMO_IDS.channels.out,
      editype: null,
      messageType: null,
      toPartnerId: null,
      toGroupId: null,
      testIndicator: null,
      envelopeProfileId: null,
      mergePolicy: { kind: 'none' },
      seq: 1,
    },
  };
}

/**
 * Seeds the demo route into tenant acme (run `seed` first). Idempotent: a second run leaves the
 * rows as they are, except the folders, the grammars and the compiled mapping, which it updates so
 * that a moved checkout or a newer SDK takes effect. Publish the tenant's snapshot afterwards.
 */
export async function seedDemoRoute(db: Database, input: DemoRouteInput): Promise<DemoRouteRows> {
  const rows = demoRouteRows(input);
  await withTenant(db, DEMO_IDS.tenant, async (tx) => {
    for (const g of rows.grammars) {
      await insertValidated(tx, grammar, g).onConflictDoUpdate({
        target: grammar.id,
        set: { body: g.body, checksum: g.checksum },
      });
    }
    await tx.insert(codeList).values(rows.codeLists).onConflictDoNothing();
    await insertValidated(tx, codeListEntry, rows.codeListEntries).onConflictDoNothing();
    // The mapping points at its version, which points back: insert it without, then set it.
    await tx
      .insert(mapping)
      .values({ ...rows.mapping, currentVersionId: null })
      .onConflictDoNothing();
    const { source, compiledJs, sourceMap, sdkVersion, sourceHash } = rows.mappingVersion;
    await tx.insert(mappingVersion).values(rows.mappingVersion).onConflictDoUpdate({
      target: mappingVersion.id,
      set: { source, compiledJs, sourceMap, sdkVersion, sourceHash },
    });
    await tx
      .update(mapping)
      .set({ currentVersionId: rows.mapping.currentVersionId })
      .where(eq(mapping.id, rows.mapping.id));
    await tx.insert(translationRule).values(rows.rule).onConflictDoNothing();
    for (const c of rows.channels) {
      await insertValidated(tx, channel, c).onConflictDoUpdate({
        target: channel.id,
        set: { settings: c.settings },
      });
    }
    await insertValidated(tx, route, rows.route).onConflictDoNothing();
    await tx.insert(routeInbound).values(rows.inbound).onConflictDoNothing();
    await insertValidated(tx, routeOutbound, rows.outbound).onConflictDoNothing();
  });
  return rows;
}
