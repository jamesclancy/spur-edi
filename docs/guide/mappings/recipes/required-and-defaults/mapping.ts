import { defineMapping } from '@spur/mapping-sdk';

export default defineMapping({
  from: { editype: 'csv', messageType: 'acme_order_v1' },
  to: { editype: 'json', messageType: 'acme_order_v1' },
  map(inn, ctx) {
    // require: no value stops the document with FIELD_MISSING, naming the path and the field.
    const orderNumber = inn.require('ORDER/HDR', 'orderNumber');
    // value: no value is null, so a default can take its place.
    const buyerName = inn.value('ORDER/HDR', 'buyer.name') ?? ctx.partners.from.name;
    const out = ctx.newDoc();
    out.set('header', {
      orderNumber,
      orderDate: ctx.fmt.date(inn.require('ORDER/HDR', 'orderDate'), 'CCYYMMDD', 'ISO'),
      buyer: { id: ctx.partners.from.code, name: buyerName },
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
