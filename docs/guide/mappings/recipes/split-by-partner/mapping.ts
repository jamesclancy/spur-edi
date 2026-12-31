import { defineMapping } from '@spur/mapping-sdk';

// One CSV file from a marketplace holds orders for several buyers. Each order becomes its own
// JSON document, sent to the partner the BUYER_PARTNER code list names for its buyer.
export default defineMapping({
  from: { editype: 'csv', messageType: 'acme_order_v1' },
  to: { editype: 'json', messageType: 'acme_order_v1' },
  map(inn, ctx) {
    for (const order of inn.all('ORDER')) {
      const hdr = order.one('HDR');
      if (!hdr) continue;
      const orderNumber = hdr.get('orderNumber') ?? '';
      const buyer = hdr.get('buyer.name') ?? '';
      const out = ctx.newDoc();
      out.set('header', {
        orderNumber,
        orderDate: ctx.fmt.date(hdr.get('orderDate'), 'CCYYMMDD', 'ISO'),
        buyer: { name: buyer },
      });
      for (const lin of order.all('LIN')) {
        out.add('lines').add('line', {
          lineNumber: lin.get('lineNumber'),
          item: lin.get('item'),
          quantity: lin.get('quantity'),
        });
      }
      // No toPartner: the document goes to the route's default receiving partner.
      const toPartner = ctx.codes.lookup('BUYER_PARTNER', buyer, 'partner');
      ctx.emit(out, { businessRef: orderNumber, ...(toPartner ? { toPartner } : {}) });
    }
  },
});
