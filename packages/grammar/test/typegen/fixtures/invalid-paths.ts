// AC2 (REQ-GRM-013, section 18 minimum): wrong paths and fields fail type-checking. Compiled
// against types generated from the sample grammars edifact/ORDERS_D96A and json/acme_order_v1.
import { defineMapping } from '@spur/mapping-sdk';

export default defineMapping({
  from: { editype: 'edifact', messageType: 'ORDERS_D96A' },
  to: { editype: 'json', messageType: 'acme_order_v1' },
  map(inn, ctx) {
    const out = ctx.newDoc();
    // @ts-expect-error XYZ is not a path of ORDERS_D96A
    inn.one('XYZ');
    // @ts-expect-error LIX is not a step under SG25
    inn.all('SG25/LIX[1082=10]');
    // @ts-expect-error 9999 is not a field of ORDERS_D96A
    inn.value('BGM', '9999');
    const node = inn.one('BGM');
    // @ts-expect-error 9999 is not a field of ORDERS_D96A
    node?.get('9999');
    // @ts-expect-error output paths follow the `to` grammar
    out.add('invoice/lines');
    // @ts-expect-error `order` is not a path of the json/acme_order_v1 sample (Q-233)
    out.set('order', { number: 'PO-1' });
    // @ts-expect-error C186 does not repeat, so it takes no index
    node?.get('C186[1].6063');

    // Valid forms from section 9 still pass.
    inn.all('SG25/LIN[1082=10]/QTY[C186.6063=21]');
    inn.one('SG2[last]/NAD');
    inn.one('SG2[NAD.3035!=BY][1]/LOC');
    inn.count('SG25[3]');
    return out;
  },
});
