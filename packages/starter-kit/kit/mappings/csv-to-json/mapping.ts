import { defineMapping } from '@spur/mapping-sdk';

// Starter kit: a CSV order file to JSON. One file may hold several orders; each becomes its own
// JSON document, named by its order number (the business reference).
export default defineMapping({
  from: { editype: 'csv', messageType: 'kit_order_v1' },
  to: { editype: 'json', messageType: 'kit_order_v1' },
  map(inn, ctx) {
    for (const order of inn.all('ORDER')) {
      const hdr = order.one('HDR');
      const po = hdr?.get('orderNumber');
      if (!hdr || !po) return ctx.fail('KIT_NO_ORDER_NUMBER', 'an order has no order number');
      const out = ctx.newDoc();
      out.set('header', {
        orderNumber: po,
        orderDate: ctx.fmt.date(hdr.get('orderDate'), 'CCYYMMDD', 'ISO'),
        buyer: { id: ctx.partners.from.code, name: hdr.get('buyer.name') },
      });
      for (const lin of order.all('LIN')) {
        out.add('lines').add('line', {
          lineNumber: lin.get('lineNumber'),
          item: lin.get('item'),
          quantity: lin.get('quantity'),
        });
      }
      ctx.emit(out, { businessRef: po });
    }
  },
});
