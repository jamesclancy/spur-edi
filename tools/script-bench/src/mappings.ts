// The mappings the benchmark runs (WP-207). `SECTION_10` is the section 10 example, as in
// packages/test-fixtures/mappings/samples/edifact-orders-to-json; REQ-SCR-014 is judged on it.
// The other four isolate one cost each, so the report can break the section 10 time down:
//   fixed   a trivial mapping on a one-line order: bootstrap, SDK prelude, seal, thread hops;
//   input   the trivial mapping on the full order: plus sending the tree and building the Doc;
//   reads   every path lookup and field read of the example, nothing written;
//   writes  every tree write of the example (one line record per order line), nothing read.

const HEAD = `import { defineMapping } from '@spur/mapping-sdk';

export default defineMapping({
  from: { editype: 'edifact', messageType: 'ORDERS_D96A' },
  to: { editype: 'json', messageType: 'acme_order_v1' },
  map(inn, ctx) {
`;
const TAIL = `  },
});
`;

export const SECTION_10 = `${HEAD}    const out = ctx.newDoc();
    const po = inn.require('BGM', '1004');
    ctx.setBusinessRef(po);
    out.set('header', {
      orderNumber: po,
      orderDate: ctx.fmt.date(inn.value('DTM[C507.2005=137]', 'C507.2380'), 'CCYYMMDD', 'ISO'),
      buyer: { id: ctx.partners.from.code },
    });
    for (const sg of inn.all('SG25')) {
      const lin = sg.one('LIN');
      const qty = sg.one('QTY[C186.6063=21]');
      if (!lin || !qty)
        return ctx.fail('NO_ORDER_QTY', \`line \${lin?.get('1082')} has no ordered quantity\`);
      out.add('lines').add('line', {
        lineNumber: lin.get('1082'),
        item: lin.get('C212.7140'),
        quantity: qty.get('C186.6060'),
      });
    }
    return out;
${TAIL}`;

const TRIVIAL = `${HEAD}    return ctx.newDoc();
${TAIL}`;

const READS = `${HEAD}    let n = inn.require('BGM', '1004').length;
    n += (inn.value('DTM[C507.2005=137]', 'C507.2380') ?? '').length;
    for (const sg of inn.all('SG25')) {
      const lin = sg.one('LIN');
      const qty = sg.one('QTY[C186.6063=21]');
      n += (lin?.get('1082') ?? '').length + (lin?.get('C212.7140') ?? '').length;
      n += (qty?.get('C186.6060') ?? '').length;
    }
    ctx.setBusinessRef(String(n));
    return ctx.newDoc();
${TAIL}`;

const WRITES = `${HEAD}    const out = ctx.newDoc();
    out.set('header', { orderNumber: 'PO-1', orderDate: '2026-12-21', buyer: { id: 'B' } });
    const lines = __LINES__;
    for (let i = 1; i <= lines; i++) {
      out.add('lines').add('line', { lineNumber: String(i), item: '4000000000000', quantity: '12' });
    }
    return out;
${TAIL}`;

export type ScenarioName = 'fixed' | 'input' | 'reads' | 'writes' | 'section10';

/** The mapping source of each scenario, for an order of `lines` lines. */
export function scenarioSources(lines: number): Record<ScenarioName, string> {
  return {
    fixed: TRIVIAL,
    input: TRIVIAL,
    reads: READS,
    writes: WRITES.replace('__LINES__', String(lines)),
    section10: SECTION_10,
  };
}
