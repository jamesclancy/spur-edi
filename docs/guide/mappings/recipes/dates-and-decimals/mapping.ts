import { type Decimal, defineMapping } from '@spur/mapping-sdk';

export default defineMapping({
  from: { editype: 'csv', messageType: 'acme_order_v1' },
  to: { editype: 'json', messageType: 'cookbook_invoice_v1' },
  map(inn, ctx) {
    const out = ctx.newDoc();
    // The run clock: ctx.now() is an ISO instant, the same on every retry of the document.
    const now = ctx.now();
    const header = out.set('header', {
      orderNumber: inn.require('ORDER/HDR', 'orderNumber'),
      orderDate: ctx.fmt.date(inn.require('ORDER/HDR', 'orderDate'), 'CCYYMMDD', 'ISO'),
      issuedAt: now,
      issuedStamp: ctx.fmt.date(now.slice(0, 16), 'ISO', 'CCYYMMDDHHmm'),
    });
    let total: Decimal | null = null;
    const lines = inn.count('ORDER/LIN');
    for (let i = 1; i <= lines; i++) {
      const lin = `ORDER/LIN[${i}]`;
      // Doc.decimal reads a field as a Decimal; never do amounts with number.
      const quantity = inn.decimal(lin, 'quantity');
      const unitPrice = inn.decimal(lin, 'unitPrice');
      const amount = quantity && unitPrice ? quantity.times(unitPrice).toDecimalPlaces(2) : null;
      if (amount) total = total ? total.plus(amount) : amount;
      else ctx.log.warn('line without a unit price', { line: i });
      out.add('lines').add('line', {
        lineNumber: inn.value(lin, 'lineNumber'),
        item: inn.value(lin, 'item'),
        quantity,
        unitPrice: ctx.fmt.decimal(inn.value(lin, 'unitPrice'), 2),
        amount: amount?.toFixed(2),
      });
    }
    if (total) header.set('total', total.toFixed(2));
    return out;
  },
});
