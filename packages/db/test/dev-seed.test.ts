import { JSONB_COLUMN_SCHEMAS, uuidV7Schema } from '@spur/domain';
import { describe, expect, it } from 'vitest';
import { DEMO_CODE_LISTS, DEMO_IDS, DEMO_SAMPLE_ORDERS, demoRouteRows } from '../src/dev-seed.ts';
import { SEED_IDS, tenantSeed } from '../src/seed-data.ts';
import { demoInput } from './dev-seed-input.ts';

const allIds = (value: unknown): string[] =>
  typeof value === 'string' ? [value] : Object.values(value as object).flatMap(allIds);

describe('development seed demo route (WP-310)', () => {
  it('WP-310 the demo rows are pure, in tenant acme, with fixed distinct UUIDv7 ids', () => {
    const rows = demoRouteRows(demoInput());
    expect(demoRouteRows(demoInput())).toEqual(rows);
    const ids = [
      ...allIds(DEMO_IDS).filter((id) => id !== SEED_IDS.tenants.acme),
      ...allIds(SEED_IDS),
    ];
    ids.push(...rows.codeLists.map((l) => l.id));
    expect(new Set(ids).size).toBe(ids.length);
    for (const id of ids) expect(uuidV7Schema.safeParse(id).success, id).toBe(true);
    const tenants = Object.values(rows).flatMap((r) => (Array.isArray(r) ? r : [r]));
    expect(new Set(tenants.map((r) => r.tenantId))).toEqual(new Set([SEED_IDS.tenants.acme]));
  });

  it('WP-310 a localdir route from the demo inbound folder to the demo outbound folder with merge none', () => {
    const rows = demoRouteRows(demoInput('/data/demo'));
    expect(rows.channels.map((c) => [c.type, c.direction, c.settings])).toEqual([
      ['localdir', 'in', { folder: '/data/demo/inbound', postAction: 'delete' }],
      ['localdir', 'out', { folder: '/data/demo/outbound' }],
    ]);
    expect(rows.route).toMatchObject({ code: 'DEMO-ORDERS', mode: 'translate', active: true });
    expect(rows.inbound).toMatchObject({ channelId: DEMO_IDS.channels.in, editype: 'edifact' });
    expect(rows.outbound).toMatchObject({
      channelId: DEMO_IDS.channels.out,
      mergePolicy: { kind: 'none' },
    });
    expect(rows.rule).toMatchObject({ mappingId: rows.mapping.id, active: true });
    expect(rows.mappingVersion).toMatchObject({ status: 'published', version: 1 });
    expect(rows.mapping.currentVersionId).toBe(rows.mappingVersion.id);
    expect(rows.grammars.map((g) => [g.messageType, g.status])).toEqual([
      ['ORDERS_D96A', 'published'],
      ['acme_order_v1', 'published'],
    ]);
    expect(rows.codeLists.map((l) => l.code)).toEqual(Object.keys(DEMO_CODE_LISTS));
  });

  it('REQ-DB-004 every jsonb value of the demo rows passes its column schema', () => {
    const rows = demoRouteRows(demoInput());
    const check = (key: keyof typeof JSONB_COLUMN_SCHEMAS, value: unknown) =>
      expect(JSONB_COLUMN_SCHEMAS[key].safeParse(value).success, key).toBe(true);
    for (const g of rows.grammars) check('grammar.body', g.body);
    for (const c of rows.channels) check('channel.settings', c.settings);
    for (const e of rows.codeListEntries) check('code_list_entry.values', e.values);
    check('route.settings', rows.route.settings);
    check('route_outbound.merge_policy', rows.outbound.mergePolicy);
  });

  it('WP-310 the sample file names seeded identifiers of acme and only codes of the demo lists', () => {
    const glns = tenantSeed('acme')
      .identifiers.filter((i) => i.standard === 'edifact')
      .map((i) => `${i.value}:${i.qualifier}`);
    const [, , sender, receiver] = DEMO_SAMPLE_ORDERS.split("'")[0]?.split('+') ?? [];
    expect(glns).toContain(sender);
    expect(glns).toContain(receiver);
    expect(DEMO_CODE_LISTS.edifact_1001).toContain('220');
    expect(DEMO_CODE_LISTS.edifact_6063).toContain('21');
  });
});
