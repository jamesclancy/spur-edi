// The section 10 example mapping, copied exactly from specs/sections/10-mapping-scripts.md.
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
      orderDate: ctx.fmt.date(inn.value('DTM[C507.2005=137]', 'C507.2380'), 'CCYYMMDD', 'ISO'),
      buyer: { id: ctx.partners.from.code },
    });
    for (const sg of inn.all('SG25')) {
      const lin = sg.one('LIN');
      const qty = sg.one('QTY[C186.6063=21]');
      if (!lin || !qty)
        return ctx.fail('NO_ORDER_QTY', `line ${lin?.get('1082')} has no ordered quantity`);
      out.add('lines').add('line', {
        lineNumber: lin.get('1082'),
        item: lin.get('C212.7140'),
        quantity: qty.get('C186.6060'),
      });
    }
    return out;
  },
});
