import { defineMapping } from '@spur/mapping-sdk';

interface Seen {
  firstSeen: string;
  lines: number;
}

const NINETY_DAYS = 90 * 24 * 60 * 60;

export default defineMapping({
  from: { editype: 'csv', messageType: 'acme_order_v1' },
  to: { editype: 'json', messageType: 'acme_order_v1' },
  map(inn, ctx) {
    const orderNumber = inn.require('ORDER/HDR', 'orderNumber');
    const key = `${ctx.partners.from.code}:${orderNumber}`;
    // State is read from the store; a write is buffered and commits only if the document succeeds.
    const seen = ctx.state.get<Seen>('orders-seen', key);
    if (seen) return ctx.skip(`order ${orderNumber} was already received on ${seen.firstSeen}`);
    const lines = inn.all('ORDER/LIN');
    ctx.state.set(
      'orders-seen',
      key,
      { firstSeen: ctx.now(), lines: lines.length } satisfies Seen,
      { ttlSeconds: NINETY_DAYS },
    );
    const out = ctx.newDoc();
    out.set('header', {
      orderNumber,
      orderDate: ctx.fmt.date(inn.require('ORDER/HDR', 'orderDate'), 'CCYYMMDD', 'ISO'),
    });
    for (const lin of lines) {
      out.add('lines').add('line', {
        lineNumber: lin.get('lineNumber'),
        item: lin.get('item'),
        quantity: lin.get('quantity'),
      });
    }
    return out;
  },
});
