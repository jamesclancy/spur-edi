// AC3 (section 9, section 10): relative paths from a DocNode and repeated field addresses.
import { type DocNode, defineMapping } from '@spur/mapping-sdk';

export default defineMapping({
  from: { editype: 'edifact', messageType: 'INVOIC_TEST' },
  to: { editype: 'json', messageType: 'acme_order_v1' },
  map(inn, ctx) {
    const out = ctx.newDoc();
    for (const lin of inn.all('SG25/LIN')) {
      const qty = lin.one('QTY[C186.6063=21]');
      const moa: DocNode<'INVOIC_TEST'> | null = lin.one('MOA');
      out.add('order/lines', {
        qty: qty?.get('C186.6060') ?? null,
        amount: moa?.get('C516[1].5025') ?? null,
        currency: moa?.get('C516.6345') ?? null,
        last: moa?.get('C516[2].5004') ?? null,
      });
      lin.all('SG26/ALC');
      // @ts-expect-error not a path anywhere in INVOIC_TEST
      lin.one('QTX');
      // @ts-expect-error C186 does not repeat
      qty?.get('C186[1].6060');
    }
    inn.value('SG25/MOA[C516[1].5025=203]', 'C516[1].5004');
    return out;
  },
});
