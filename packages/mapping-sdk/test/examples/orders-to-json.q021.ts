// SPEC-Q-021: the section 10 example with `return` added before `ctx.fail`, the one edit it needs
// to type-check under strict. test/examples/orders-to-json.ts keeps the verbatim copy.
import { defineMapping } from '@spur/mapping-sdk';

export default defineMapping({
  from: { editype: 'edifact', messageType: 'ORDERS_D96A' },
  to: { editype: 'json', messageType: 'acme_order_v1' },
  map(inn, ctx) {
    const out = ctx.newDoc();
    const po = inn.require('BGM', '1004');
    ctx.setBusinessRef(po);
    out.set('order', {
      number: po,
      buyer: ctx.partners.from.code,
      date: ctx.fmt.date(inn.value('DTM[C507.2005=137]', 'C507.2380'), 'CCYYMMDD', 'ISO'),
    });
    for (const lin of inn.all('SG25/LIN')) {
      const qty = lin.one('QTY[C186.6063=21]');
      if (!qty) return ctx.fail('NO_ORDER_QTY', `line ${lin.get('1082')} has no ordered quantity`);
      out.add('order/lines', {
        line: lin.get('1082'),
        gtin: lin.get('C212.7140'),
        qty: qty.get('C186.6060'),
        uom: ctx.codes.lookup('uom', qty.get('C186.6411') ?? 'PCE'),
      });
    }
    return out;
  },
});
