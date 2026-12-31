# Recipe: one input to several outputs

One inbound file can hold documents for several receivers, such as a marketplace export with orders
for many buyers. The mapping emits one document per order and names the receiving partner of each.

The recipe is the folder `docs/guide/mappings/recipes/split-by-partner/`:
the mapping, its `mapping.json`, and one folder per test case under `cases/`.

## The mapping

```ts file=mapping.ts
import { defineMapping } from '@spur/mapping-sdk';

// One CSV file from a marketplace holds orders for several buyers. Each order becomes its own
// JSON document, sent to the partner the BUYER_PARTNER code list names for its buyer.
export default defineMapping({
  from: { editype: 'csv', messageType: 'acme_order_v1' },
  to: { editype: 'json', messageType: 'acme_order_v1' },
  map(inn, ctx) {
    for (const order of inn.all('ORDER')) {
      const hdr = order.one('HDR');
      if (!hdr) continue;
      const orderNumber = hdr.get('orderNumber') ?? '';
      const buyer = hdr.get('buyer.name') ?? '';
      const out = ctx.newDoc();
      out.set('header', {
        orderNumber,
        orderDate: ctx.fmt.date(hdr.get('orderDate'), 'CCYYMMDD', 'ISO'),
        buyer: { name: buyer },
      });
      for (const lin of order.all('LIN')) {
        out.add('lines').add('line', {
          lineNumber: lin.get('lineNumber'),
          item: lin.get('item'),
          quantity: lin.get('quantity'),
        });
      }
      // No toPartner: the document goes to the route's default receiving partner.
      const toPartner = ctx.codes.lookup('BUYER_PARTNER', buyer, 'partner');
      ctx.emit(out, { businessRef: orderNumber, ...(toPartner ? { toPartner } : {}) });
    }
  },
});
```

## How it works

- `order.one('HDR')` and `order.all('LIN')` read relative to the `ORDER` group, so each order's
  lines stay with their header.
- `ctx.emit(doc, opts)` sends a document. `toPartner` names the receiving partner by code,
  `businessRef` sets its business reference, and `filenameHint` is passed to an outbound file
  name hook.
- Without `toPartner`, the receiving partner defaults to the sender of the inbound document (a
  reply flow). CSV, JSON and XML files carry no envelope, so their partners come from the inbound
  leg's fixed partners unless the mapping names one with `toPartner`.
- Emitted documents count towards the limit of 10,000 output documents.
- The expected file of a case lists every emitted document in order, here as a JSON array.
- The test bench compares documents, not their receivers. Each case of this recipe also has a
  `routing.json` with the expected `toPartner` and `businessRef` of each document, which the guide's
  build checks.

## Test cases

| Case | What it shows |
| --- | --- |
| `two-buyers` | Two orders, two buyers, each mapped to a partner code. |
| `unknown-buyer` | The second buyer is not in `BUYER_PARTNER`: its document has no `toPartner` and takes the default. |

Run them from the repository root:

```sh
node apps/cli/src/bin.ts mapping test docs/guide/mappings/recipes/split-by-partner
```

Back to [mappings](../../index.md#cookbook).
