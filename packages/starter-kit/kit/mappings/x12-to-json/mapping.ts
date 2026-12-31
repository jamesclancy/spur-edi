import { defineMapping } from '@spur/mapping-sdk';

// Starter kit: the invented X12 transaction set ZZ_DEMO_ORDER (ST01 ZZ1) to the JSON order. The
// translation rule for the partner group KIT-BUYERS picks this mapping for every buyer in it.
export default defineMapping({
  from: { editype: 'x12', messageType: 'ZZ_DEMO_ORDER' },
  to: { editype: 'json', messageType: 'kit_order_v1' },
  map(inn, ctx) {
    const set = 'FUNCTIONAL_GROUP/TRANSACTION_SET';
    const po = inn.require(`${set}/ZHD`, 'ZHD01');
    ctx.setBusinessRef(po);
    const out = ctx.newDoc();
    out.set('header', {
      orderNumber: po,
      orderDate: ctx.fmt.date(inn.value(`${set}/ZHD`, 'ZHD02'), 'CCYYMMDD', 'ISO'),
      buyer: { id: ctx.partners.from.code, name: ctx.partners.from.name },
    });
    for (const loop of inn.all(`${set}/ZLN_LOOP`)) {
      const zln = loop.one('ZLN');
      if (!zln) continue;
      out.add('lines').add('line', {
        lineNumber: zln.get('ZLN01'),
        item: zln.get('ZLN02.ZLN02-02'),
        quantity: zln.get('ZLN03'),
      });
    }
    return out;
  },
});
