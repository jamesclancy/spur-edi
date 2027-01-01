import { defineMapping } from '@spur/mapping-sdk';

// The invented ZZTEST message of the repository's test directory to the JSON order: one order per
// message, one order line per widget.
export default defineMapping({
  from: { editype: 'edifact', messageType: 'ZZTEST_D96A' },
  to: { editype: 'json', messageType: 'acme_order_v1' },
  map(inn, ctx) {
    const reference = inn.require('UNH', '0062');
    ctx.setBusinessRef(reference);
    const out = ctx.newDoc();
    out.set('header', {
      orderNumber: reference,
      orderDate: ctx.now().slice(0, 10),
      buyer: { id: ctx.partners.from.code, name: ctx.partners.from.name },
    });
    let lineNumber = 0;
    for (const group of inn.all('SG1')) {
      const widget = group.one('WGT');
      if (!widget) continue;
      lineNumber += 1;
      out.add('lines').add('line', {
        lineNumber,
        item: widget.get('Z901.9002') ?? widget.get('Z901.9001'),
        quantity: widget.get('9003'),
      });
    }
    return out;
  },
});
