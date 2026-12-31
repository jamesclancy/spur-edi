import { defineMapping } from '@spur/mapping-sdk';

// Starter kit: a JSON order to XML. JSON field ids are the JSON keys; XML ids are prefixed
// element names, and `@name` ids are attributes.
export default defineMapping({
  from: { editype: 'json', messageType: 'kit_order_v1' },
  to: { editype: 'xml', messageType: 'kit_order_v1' },
  map(inn, ctx) {
    const po = inn.require('header', 'orderNumber');
    ctx.setBusinessRef(po);
    const out = ctx.newDoc();
    out.add('acme:Header', {
      '@id': po,
      'acme:Date': inn.value('header', 'orderDate'),
      'acme:Buyer': { 'acme:Name': inn.value('header', 'buyer.name') ?? ctx.partners.from.name },
    });
    for (const line of inn.all('lines/line')) {
      out.add('Lines').add('acme:Line', {
        '@number': line.get('lineNumber'),
        'acme:Item': line.get('item'),
        'acme:Quantity': ctx.fmt.decimal(line.get('quantity'), 2),
      });
    }
    return out;
  },
});
