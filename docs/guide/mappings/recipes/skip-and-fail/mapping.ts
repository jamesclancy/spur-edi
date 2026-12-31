import { defineMapping } from '@spur/mapping-sdk';

export default defineMapping({
  from: { editype: 'csv', messageType: 'acme_order_v1' },
  to: { editype: 'json', messageType: 'acme_order_v1' },
  map(inn, ctx) {
    const orderNumber = inn.require('ORDER/HDR', 'orderNumber');
    // skip: nothing is sent and the input is marked discarded, with the reason.
    if (orderNumber.startsWith('TEST-')) return ctx.skip(`${orderNumber} is a test order`);
    const out = ctx.newDoc();
    out.set('header', {
      orderNumber,
      orderDate: ctx.fmt.date(inn.require('ORDER/HDR', 'orderDate'), 'CCYYMMDD', 'ISO'),
    });
    const count = inn.count('ORDER/LIN');
    for (let i = 1; i <= count; i++) {
      const quantity = inn.decimal(`ORDER/LIN[${i}]`, 'quantity');
      // fail: the document stops with MAPPING_FAILED and your own code, for alerts and search.
      if (!quantity || quantity.isZero()) {
        return ctx.fail('ZERO_QUANTITY', `line ${i} of ${orderNumber} orders nothing`);
      }
      out.add('lines').add('line', {
        lineNumber: inn.value(`ORDER/LIN[${i}]`, 'lineNumber'),
        item: inn.value(`ORDER/LIN[${i}]`, 'item'),
        quantity,
      });
    }
    return out;
  },
});
