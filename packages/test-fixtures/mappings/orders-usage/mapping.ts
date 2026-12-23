import { defineMapping } from '@spur/mapping-sdk';

// WP-205 part 2 (AC11): a mapping with one of each section 14 usage warning. It never sets
// `header.orderNumber`, marked `usage: required` in acme_order_v1, and it reads BGM C002.1131,
// marked `not-used` in ORDERS_D96A.
export default defineMapping({
  from: { editype: 'edifact', messageType: 'ORDERS_D96A' },
  to: { editype: 'json', messageType: 'acme_order_v1' },
  map(inn, ctx) {
    const out = ctx.newDoc();
    const qualifier = inn.value('BGM', 'C002.1131');
    out.set('header', {
      orderDate: ctx.fmt.date(inn.value('DTM[C507.2005=137]', 'C507.2380'), 'CCYYMMDD', 'ISO'),
      buyer: { id: qualifier ?? ctx.partners.from.code },
    });
    for (const sg of inn.all('SG25')) {
      out.add('lines').add('line', {
        lineNumber: sg.one('LIN')?.get('1082') ?? null,
        item: sg.one('LIN')?.get('C212.7140') ?? null,
        quantity: sg.one('QTY[C186.6063=21]')?.get('C186.6060') ?? null,
      });
    }
    return out;
  },
});
