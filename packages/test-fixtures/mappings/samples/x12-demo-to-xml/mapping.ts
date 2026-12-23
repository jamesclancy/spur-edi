import { defineMapping } from '@spur/mapping-sdk';

// WP-207 sample: the invented X12 transaction set ZZ_DEMO_ORDER to the XML acme_order_v1 order.
// `fmt` turns the CCYYMMDD date into CCYY-MM-DD and gives quantities three decimals; state keeps
// the last order number per sender, written to acme:Ref as the previous order.

export default defineMapping({
  from: { editype: 'x12', messageType: 'ZZ_DEMO_ORDER' },
  to: { editype: 'xml', messageType: 'acme_order_v1' },
  map(inn, ctx) {
    const set = 'FUNCTIONAL_GROUP/TRANSACTION_SET';
    const orderNumber = inn.require(`${set}/ZHD`, 'ZHD01');
    const sender = inn.require('ISA', 'ISA06');
    const previous = ctx.state.get<string>('demo-orders', sender);
    ctx.state.set('demo-orders', sender, orderNumber);
    ctx.setBusinessRef(orderNumber);

    const out = ctx.newDoc();
    out.add('acme:Header', {
      '@id': orderNumber,
      'acme:Date': ctx.fmt.date(inn.value(`${set}/ZHD`, 'ZHD02'), 'CCYYMMDD', 'ISO'),
      // acme:Ref repeats (up to 5), so it takes a list.
      ...(previous === null ? {} : { 'acme:Ref': [`previous ${previous}`] }),
    });
    for (const loop of inn.all(`${set}/ZLN_LOOP`)) {
      const zln = loop.one('ZLN');
      if (!zln) continue;
      out.add('Lines').add('acme:Line', {
        '@number': zln.get('ZLN01'),
        'acme:Item': `${zln.get('ZLN02.ZLN02-01')}-${zln.get('ZLN02.ZLN02-02')}`,
        'acme:Quantity': ctx.fmt.decimal(zln.get('ZLN03'), 3),
      });
    }
    return out;
  },
});
