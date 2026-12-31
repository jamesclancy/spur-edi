import { defineMapping } from '@spur/mapping-sdk';

// One CSV order (an HDR line, then LIN lines) to the JSON order: the header once, a line per LIN.
export default defineMapping({
  from: { editype: 'csv', messageType: 'acme_order_v1' },
  to: { editype: 'json', messageType: 'acme_order_v1' },
  map(inn, ctx) {
    const out = ctx.newDoc();
    const hdr = inn.one('ORDER/HDR');
    if (!hdr) return ctx.fail('NO_HEADER', 'the file holds no HDR line');
    out.set('header', {
      orderNumber: hdr.get('orderNumber'),
      orderDate: ctx.fmt.date(hdr.get('orderDate'), 'CCYYMMDD', 'ISO'),
      buyer: { id: ctx.partners.from.code, name: hdr.get('buyer.name') },
    });
    for (const lin of inn.all('ORDER/LIN')) {
      out.add('lines').add('line', {
        lineNumber: lin.get('lineNumber'),
        item: lin.get('item'),
        quantity: lin.get('quantity'),
      });
    }
    return out;
  },
});
