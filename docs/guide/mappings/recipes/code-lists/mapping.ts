import { defineMapping } from '@spur/mapping-sdk';

export default defineMapping({
  from: { editype: 'csv', messageType: 'acme_order_v1' },
  to: { editype: 'json', messageType: 'acme_order_v1' },
  map(inn, ctx) {
    const out = ctx.newDoc();
    out.set('header', {
      orderNumber: inn.require('ORDER/HDR', 'orderNumber'),
      orderDate: ctx.fmt.date(inn.require('ORDER/HDR', 'orderDate'), 'CCYYMMDD', 'ISO'),
      // require: every partner has an account number; a miss stops the document (MAPPING_ERROR).
      buyer: { id: ctx.codes.require('ACCOUNTS', ctx.partners.from.code, 'account') },
    });
    for (const lin of inn.all('ORDER/LIN')) {
      const theirs = lin.get('item') ?? '';
      // lookup: a miss is null, so the mapping decides what an unknown code means.
      const ours = ctx.codes.lookup('ITEM_XREF', theirs, 'ourItem');
      if (ours === null) ctx.log.warn('item not in ITEM_XREF, sent as received', { item: theirs });
      out.add('lines').add('line', {
        lineNumber: lin.get('lineNumber'),
        item: ours ?? theirs,
        quantity: lin.get('quantity'),
      });
    }
    return out;
  },
});
