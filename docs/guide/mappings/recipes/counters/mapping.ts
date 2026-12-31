import { defineMapping } from '@spur/mapping-sdk';

export default defineMapping({
  from: { editype: 'csv', messageType: 'acme_order_v1' },
  to: { editype: 'json', messageType: 'acme_order_v1' },
  map(inn, ctx) {
    // The buyer's order number becomes the business reference, searchable in the console.
    ctx.setBusinessRef(inn.require('ORDER/HDR', 'orderNumber'));
    // Our own number: six digits, starting again at 1 each year (key sales-order@CCYY).
    // A retried document gets the same number; a new document never reuses one.
    const number = ctx.counters.next('sales-order', { pad: 6, reset: 'yearly' });
    const out = ctx.newDoc();
    out.set('header', {
      orderNumber: `SO-${ctx.now().slice(0, 4)}-${number}`,
      orderDate: ctx.fmt.date(inn.require('ORDER/HDR', 'orderDate'), 'CCYYMMDD', 'ISO'),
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
