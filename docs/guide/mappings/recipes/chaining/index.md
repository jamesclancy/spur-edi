# Recipe: chaining

Chaining runs a document the mapping made through another translation. Normalise each partner's
format into one internal format once, then keep a single mapping per target system.

The recipe is the folder `docs/guide/mappings/recipes/chaining/`:
the mapping, its `mapping.json`, and one folder per test case under `cases/`.

## The mapping

```ts file=mapping.ts
import { defineMapping } from '@spur/mapping-sdk';

// Normalise the partner's CSV into our JSON order once, send that to the archive (the returned
// document), and chain it into the translation for the receiver's ERP. The rule for
// json/acme_order_v1 with the alternative named by the partner attribute `erp` picks the mapping.
export default defineMapping({
  from: { editype: 'csv', messageType: 'acme_order_v1' },
  to: { editype: 'json', messageType: 'acme_order_v1' },
  map(inn, ctx) {
    const out = ctx.newDoc();
    out.set('header', {
      orderNumber: inn.require('ORDER/HDR', 'orderNumber'),
      orderDate: ctx.fmt.date(inn.require('ORDER/HDR', 'orderDate'), 'CCYYMMDD', 'ISO'),
      buyer: { id: ctx.partners.from.code },
    });
    for (const lin of inn.all('ORDER/LIN')) {
      out.add('lines').add('line', {
        lineNumber: lin.get('lineNumber'),
        item: lin.get('item'),
        quantity: lin.get('quantity'),
      });
    }
    const erp = ctx.partners.to.attributes.erp;
    ctx.chain(out, typeof erp === 'string' ? { alt: erp } : {});
    return out;
  },
});
```

## How it works

- `ctx.chain(doc, { alt })` hands `doc` to the rule for its message type, here
  `json/acme_order_v1`. `alt` picks among alternative rules for the same type. Here it comes from
  the receiving partner's attribute `erp`, so each receiver can have its own follow-on mapping.
- A chained document is not sent itself. This mapping also returns `out`, so the normalised order
  goes to the route's outbound leg, for example an archive.
- Chains are at most 5 deep. The documents of one chain share the 100 side-effect items.
- `ctx.partners.to.attributes` holds the partner attributes from configuration, as JSON values.
- The test bench compares returned and emitted documents, not chained ones. Each case of this
  recipe also has a `routing.json` listing the chained documents, which the guide's tests check.

## Test cases

| Case | What it shows |
| --- | --- |
| `to-erp` | The receiver has `erp: ledger`, so the order is chained with the alternative `ledger`. |
| `no-erp-attribute` | The receiver has no `erp` attribute, so the order is chained to the default rule. |

Run them from the repository root:

```sh
node apps/cli/src/bin.ts mapping test docs/guide/mappings/recipes/chaining
```

Back to [mappings](../../index.md#cookbook).
