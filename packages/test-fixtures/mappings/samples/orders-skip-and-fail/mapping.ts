import { defineMapping } from '@spur/mapping-sdk';

// WP-207 sample: EDIFACT ORDERS D96A to json acme_order_v1 with both stops. A cancellation
// (BGM 1225 = 1) is skipped; an order without a buyer (NAD+BY) fails with the tenant code NO_BUYER.

export default defineMapping({
  from: { editype: 'edifact', messageType: 'ORDERS_D96A' },
  to: { editype: 'json', messageType: 'acme_order_v1' },
  map(inn, ctx) {
    const po = inn.require('BGM', '1004');
    if (inn.value('BGM', '1225') === '1') return ctx.skip(`order ${po} is a cancellation`);
    const buyer = inn.one('SG2/NAD[3035=BY]');
    if (!buyer) return ctx.fail('NO_BUYER', `order ${po} names no buyer`);
    ctx.setBusinessRef(po);
    const out = ctx.newDoc();
    out.set('header', {
      orderNumber: po,
      orderDate: ctx.fmt.date(inn.value('DTM[C507.2005=137]', 'C507.2380'), 'CCYYMMDD', 'ISO'),
      buyer: { id: buyer.get('C082.3039') },
    });
    for (const sg of inn.all('SG25')) {
      out.add('lines').add('line', {
        lineNumber: sg.one('LIN')?.get('1082'),
        item: sg.one('LIN')?.get('C212.7140'),
        quantity: sg.one('QTY[C186.6063=21]')?.get('C186.6060') ?? '0',
      });
    }
    return out;
  },
});
