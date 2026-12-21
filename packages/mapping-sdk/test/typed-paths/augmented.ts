// AC6b (REQ-GRM-013, Q-014): a hand-written stand-in for the grammar-generated types WP-206 emits.
// Augmenting MessageTypes narrows paths and fields for that message type only.
import { type DocNode, defineMapping, type MessageTypes } from '@spur/mapping-sdk';

declare module '@spur/mapping-sdk' {
  interface MessageTypes {
    INVOIC_TEST: {
      paths: 'BGM' | 'DTM' | 'SG25/LIN' | 'QTY';
      fields: '1004' | '1082' | 'C212.7140' | 'C186.6060' | 'C507.2380';
    };
    invoice_json_test: {
      paths: 'invoice' | 'invoice/lines';
      fields: 'number' | 'line' | 'qty';
    };
  }
}

export const registered: keyof MessageTypes = 'INVOIC_TEST';

export default defineMapping({
  from: { editype: 'edifact', messageType: 'INVOIC_TEST' },
  to: { editype: 'json', messageType: 'invoice_json_test' },
  map(inn, ctx) {
    const out = ctx.newDoc();
    // Valid paths and fields pass.
    out.set('invoice', { number: inn.require('BGM', '1004') });
    for (const lin of inn.all('SG25/LIN')) {
      const qty = lin.one('QTY');
      if (!qty) return ctx.fail('NO_QTY', `line ${lin.get('1082')} has no quantity`);
      out.add('invoice/lines', { line: lin.get('1082'), qty: qty.get('C186.6060') });
      const typed: DocNode<'INVOIC_TEST'> = qty;
      typed.get('C212.7140');
    }

    // @ts-expect-error not a path of INVOIC_TEST
    inn.one('NOT_A_PATH');
    // @ts-expect-error not a path of INVOIC_TEST
    inn.value('NOT_A_PATH', '1004');
    // @ts-expect-error not a field of INVOIC_TEST
    inn.value('BGM', '9999');
    const node = inn.one('BGM');
    if (node) {
      // @ts-expect-error not a field of INVOIC_TEST
      node.get('9999');
      // @ts-expect-error not a field of INVOIC_TEST
      node.set('9999', 'x');
    }
    // @ts-expect-error output paths follow the `to` message type
    out.add('order/lines');
    return out;
  },
});

// A message type that is not registered keeps plain `string` paths.
defineMapping({
  from: { editype: 'edifact', messageType: 'ORDERS_D96A' },
  to: { editype: 'json', messageType: 'acme_order_v1' },
  map(inn) {
    inn.one('ANY/PATH/AT/ALL')?.get('any-field');
  },
});
