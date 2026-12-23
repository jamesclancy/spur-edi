import { defineMapping } from '@spur/mapping-sdk';

// WP-207 sample: the CSV acme_order_v1 file to one EDIFACT ORDERS D96A message per order. The
// message reference comes from a counter, the buyer's GLN and each item's EAN from code lists;
// an item with no EAN fails the file with the tenant code UNKNOWN_ITEM.

export default defineMapping({
  from: { editype: 'csv', messageType: 'acme_order_v1' },
  to: { editype: 'edifact', messageType: 'ORDERS_D96A' },
  map(inn, ctx) {
    const messages = [];
    for (const order of inn.all('ORDER')) {
      const hdr = order.one('HDR');
      if (!hdr) continue;
      const ref = ctx.counters.next('orders-msgref', { pad: 6 });
      const out = ctx.newDoc();
      out.add('UNH', {
        '0062': ref,
        S009: { '0065': 'ORDERS', '0052': 'D', '0054': '96A', '0051': 'UN' },
      });
      out.add('BGM', { C002: { '1001': '220' }, '1004': hdr.get('orderNumber'), '1225': '9' });
      out.add('DTM', { C507: { '2005': '137', '2380': hdr.get('orderDate'), '2379': '102' } });
      const buyer = hdr.get('buyer.name') ?? '';
      out.add('SG2').add('NAD', {
        '3035': 'BY',
        C082: { '3039': ctx.codes.require('buyer_gln', buyer), '3055': '9' },
      });
      // UNT counts the segments from UNH to UNT: four so far, two per line, then UNS and UNT.
      let segments = 4;
      for (const lin of order.all('LIN')) {
        const item = lin.get('item') ?? '';
        const ean = ctx.codes.lookup('item_ean', item);
        if (ean === null) return ctx.fail('UNKNOWN_ITEM', `item ${item} has no EAN`);
        const sg = out.add('SG25');
        sg.add('LIN', { '1082': lin.get('lineNumber'), C212: { '7140': ean, '7143': 'EN' } });
        sg.add('QTY', { C186: { '6063': '21', '6060': lin.get('quantity') } });
        segments += 2;
      }
      out.add('UNS', { '0081': 'S' });
      out.add('UNT', { '0074': String(segments + 2), '0062': ref });
      messages.push(out);
    }
    return messages;
  },
});
