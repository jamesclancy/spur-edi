import { defineMapping } from '@spur/mapping-sdk';

// The section 10 example with two changes, for WP-203 AC8:
// - `orderDate` and its `ctx.fmt.date` call are left out until WP-204 supplies `fmt`;
// - SPEC-Q-239: each order line is read from its SG25 group, because QTY is LIN's sibling in the
//   group (Q-029), not its child, so the example's `lin.one('QTY[C186.6063=21]')` finds nothing.
export default defineMapping({
  from: { editype: 'edifact', messageType: 'ORDERS_D96A' },
  to: { editype: 'json', messageType: 'acme_order_v1' },
  map(inn, ctx) {
    const out = ctx.newDoc();
    const po = inn.require('BGM', '1004');
    ctx.setBusinessRef(po);
    out.set('header', {
      orderNumber: po,
      buyer: { id: ctx.partners.from.code },
    });
    for (const sg of inn.all('SG25')) {
      const lin = sg.one('LIN');
      const qty = sg.one('QTY[C186.6063=21]');
      if (!lin || !qty)
        return ctx.fail('NO_ORDER_QTY', `line ${lin?.get('1082')} has no ordered quantity`);
      out.add('lines').add('line', {
        lineNumber: lin.get('1082'),
        item: lin.get('C212.7140'),
        quantity: qty.get('C186.6060'),
      });
    }
    return out;
  },
});
