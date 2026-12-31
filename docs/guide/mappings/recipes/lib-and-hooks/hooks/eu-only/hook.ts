import { itemCode } from '@lib/text';
import { defineHook } from '@spur/mapping-sdk';

// Route filter on an outbound leg: send only orders with at least one item on the EU price list.
export default defineHook({
  kind: 'routeFilter',
  matches(doc, ctx) {
    return doc
      .all('lines/line')
      .some((line) => ctx.codes.lookup('EU_ITEMS', itemCode(line.get('item'))) !== null);
  },
});
