// WP-706 AC6 (REQ-GRM-013, Q-744 point 4): output paths of a template grammar are typed. Compiled
// against types generated from the template/acme_letter_v1 and json/acme_order_v1 samples.
import { defineMapping } from '@spur/mapping-sdk';

export default defineMapping({
  from: { editype: 'json', messageType: 'acme_order_v1' },
  to: { editype: 'template', messageType: 'acme_letter_v1' },
  map(_inn, ctx) {
    const out = ctx.newDoc();
    const order = out.add('ORDER');
    order.add('HDR', { orderNumber: 'PO-1', 'buyer.name': 'ACME Buyer' });
    order.add('LIN', { item: 'A-100', quantity: '2' });
    out.set('ORDER/HDR', { orderNumber: 'PO-1' });
    // @ts-expect-error LINE is not a path of the template/acme_letter_v1 sample
    out.add('ORDER/LINE');
    // @ts-expect-error LETTER is not a group or record of the template grammar
    out.add('LETTER');
    return out;
  },
});
