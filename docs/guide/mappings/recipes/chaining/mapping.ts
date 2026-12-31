import { defineMapping } from '@spur/mapping-sdk';

// Normalise the partner's CSV into our JSON order once, send that to the archive (the returned
// document), and chain it into the translation for the receiver's ERP. The rule for
// json/acme_order_v1 with the alternative named by the partner attribute `erp` picks the mapping.
export default defineMapping({
  from: { editype: 'csv', messageType: 'acme_order_v1' },
  to: { editype: 'json', messageType: 'acme_order_v1' },
  map(inn, ctx) {
    const out = ctx.newDoc();
    out.set('header', {
      orderNumber: inn.require('ORDER/HDR', 'orderNumber'),
      orderDate: ctx.fmt.date(inn.require('ORDER/HDR', 'orderDate'), 'CCYYMMDD', 'ISO'),
      buyer: { id: ctx.partners.from.code },
    });
    for (const lin of inn.all('ORDER/LIN')) {
      out.add('lines').add('line', {
        lineNumber: lin.get('lineNumber'),
        item: lin.get('item'),
        quantity: lin.get('quantity'),
      });
    }
    const erp = ctx.partners.to.attributes.erp;
    ctx.chain(out, typeof erp === 'string' ? { alt: erp } : {});
    return out;
  },
});
