import { defineMapping } from '@spur/mapping-sdk';

// Starter kit: ZZ_DEMO_ORDER from KIT-SOUTH only. KIT-SOUTH sends its own item numbers (reference
// kind BUY); the code list KIT-ITEMS turns them into ours. Its partner rule scores higher than
// the group rule of KIT-BUYERS, so this mapping wins for KIT-SOUTH (REQ-PRT-010).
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
      const ref = zln.get('ZLN02.ZLN02-02') ?? '';
      const item =
        zln.get('ZLN02.ZLN02-01') === 'BUY' ? ctx.codes.require('KIT-ITEMS', ref, 'item') : ref;
      out
        .add('lines')
        .add('line', { lineNumber: zln.get('ZLN01'), item, quantity: zln.get('ZLN03') });
    }
    return out;
  },
});
