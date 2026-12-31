import { defineMapping } from '@spur/mapping-sdk';

// Starter kit: a fixed-width order to CSV. Fixed-width fields arrive with their padding removed;
// the buyer name comes from the sending partner, as the fixed-width file does not carry it.
export default defineMapping({
  from: { editype: 'fixed', messageType: 'kit_order_v1' },
  to: { editype: 'csv', messageType: 'kit_order_v1' },
  map(inn, ctx) {
    const po = inn.require('HDR', 'orderNumber');
    ctx.setBusinessRef(po);
    const out = ctx.newDoc();
    const order = out.add('ORDER');
    order.add('HDR', {
      recordType: 'HDR',
      orderNumber: po,
      orderDate: inn.value('HDR', 'orderDate'),
      buyer: { name: ctx.partners.from.name, city: inn.value('HDR', 'shipTo.city') },
    });
    for (const lines of inn.all('LINES')) {
      const lin = lines.one('LIN');
      if (!lin) continue;
      order.add('LIN', {
        recordType: 'LIN',
        lineNumber: lin.get('lineNumber'),
        item: lin.get('item'),
        quantity: lin.get('quantity'),
      });
    }
    return out;
  },
});
