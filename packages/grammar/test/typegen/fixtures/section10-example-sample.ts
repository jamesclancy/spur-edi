// The section 10 example with its output written to the sample json/acme_order_v1 grammar
// (`header`, `lines/line`) instead of `order` and `order/lines` (SPEC-Q-233).
import { defineMapping } from '@spur/mapping-sdk';

export default defineMapping({
  from: { editype: 'edifact', messageType: 'ORDERS_D96A' },
  to: { editype: 'json', messageType: 'acme_order_v1' },
  map(inn, ctx) {
    const out = ctx.newDoc();
    const po = inn.require('BGM', '1004');
    ctx.setBusinessRef(po);
    out.set('header', {
      orderNumber: po,
      buyer: { id: ctx.partners.from.code },
      orderDate: ctx.fmt.date(inn.value('DTM[C507.2005=137]', 'C507.2380'), 'CCYYMMDD', 'ISO'),
    });
    for (const lin of inn.all('SG25/LIN')) {
      const qty = lin.one('QTY[C186.6063=21]');
      if (!qty) return ctx.fail('NO_ORDER_QTY', `line ${lin.get('1082')} has no ordered quantity`);
      out.add('lines/line', {
        lineNumber: lin.get('1082'),
        item: lin.get('C212.7140'),
        quantity: qty.get('C186.6060'),
        unit: ctx.codes.lookup('uom', qty.get('C186.6411') ?? 'PCE'),
      });
    }
    return out;
  },
});
