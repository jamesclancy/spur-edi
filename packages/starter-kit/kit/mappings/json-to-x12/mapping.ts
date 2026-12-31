import { defineMapping } from '@spur/mapping-sdk';

// Starter kit: a JSON order to the invented X12 transaction set ZZ_DEMO_ORDER (ST01 ZZ1) for
// KIT-SOUTH. The mapping writes the transaction set from ST to SE; the envelope stage adds ISA and
// GS from KIT-SOUTH's envelope profile, whose functionalIds give ZZ1 its GS01, and replaces the
// control numbers and the segment count. An output goes back to the sender unless the mapping
// names another partner: this one is sent to the order's receiver, KIT-SOUTH.
export default defineMapping({
  from: { editype: 'json', messageType: 'kit_order_v1' },
  to: { editype: 'x12', messageType: 'ZZ_DEMO_ORDER' },
  map(inn, ctx) {
    const po = inn.require('header', 'orderNumber');
    const out = ctx.newDoc();
    const set = 'FUNCTIONAL_GROUP/TRANSACTION_SET';
    out.add(`${set}/ST`, { ST01: 'ZZ1', ST02: '0001' });
    out.add(`${set}/ZHD`, {
      ZHD01: po,
      ZHD02: ctx.fmt.date(inn.value('header', 'orderDate'), 'ISO', 'CCYYMMDD'),
    });
    const lines = inn.all('lines/line');
    for (const line of lines) {
      out.add(`${set}/ZLN_LOOP`).add('ZLN', {
        ZLN01: line.get('lineNumber'),
        ZLN02: { 'ZLN02-01': 'SKU', 'ZLN02-02': line.get('item') },
        ZLN03: line.get('quantity'),
      });
    }
    out.add(`${set}/ZTT`, { ZTT01: String(lines.length) });
    out.add(`${set}/SE`, { SE01: String(lines.length + 4), SE02: '0001' });
    ctx.emit(out, { toPartner: ctx.partners.to.code, businessRef: po });
  },
});
