# Recipe: numbers from counters

Your own document numbers, such as sales order numbers, come from counters: named, per tenant,
and safe under retries.

The recipe is the folder `docs/guide/mappings/recipes/counters/`:
the mapping, its `mapping.json`, and one folder per test case under `cases/`.

## The mapping

```ts file=mapping.ts
import { defineMapping } from '@spur/mapping-sdk';

export default defineMapping({
  from: { editype: 'csv', messageType: 'acme_order_v1' },
  to: { editype: 'json', messageType: 'acme_order_v1' },
  map(inn, ctx) {
    // The buyer's order number becomes the business reference, searchable in the console.
    ctx.setBusinessRef(inn.require('ORDER/HDR', 'orderNumber'));
    // Our own number: six digits, starting again at 1 each year (key sales-order@CCYY).
    // A retried document gets the same number; a new document never reuses one.
    const number = ctx.counters.next('sales-order', { pad: 6, reset: 'yearly' });
    const out = ctx.newDoc();
    out.set('header', {
      orderNumber: `SO-${ctx.now().slice(0, 4)}-${number}`,
      orderDate: ctx.fmt.date(inn.require('ORDER/HDR', 'orderDate'), 'CCYYMMDD', 'ISO'),
    });
    for (const lin of inn.all('ORDER/LIN')) {
      out.add('lines').add('line', {
        lineNumber: lin.get('lineNumber'),
        item: lin.get('item'),
        quantity: lin.get('quantity'),
      });
    }
    return out;
  },
});
```

## How it works

- `ctx.counters.next(key, { pad, reset })` returns the next number as text. `pad: 6` left-pads it
  with zeros.
- `reset: 'yearly'` counts under `sales-order@CCYY` and `reset: 'daily'` under
  `sales-order@CCYYMMDD`, using the run clock's date, so each year or day starts again at 1.
  Keys must not contain `#` or `@`.
- A retried document gets the same numbers it got the first time: allocations are recorded per
  input document, counter and call. Numbers are only committed when the document succeeds.
- Each counter call is one of the 100 side-effect items a document may commit, plus one per
  counter used.
- `ctx.setBusinessRef` records the buyer's order number as the business reference of the input
  and of the documents produced after it, so you can search for it in the console.
- In a test case, `counters` in `ctx.json` sets the value the first `next` returns, by stored key.

## Test cases

| Case | What it shows |
| --- | --- |
| `this-year` | The yearly counter `sales-order@2026` starts at 41, so the number is `SO-2026-000041`. |
| `first-of-year` | The run clock is in 2027 and that year's counter has no value yet, so it starts at 1. |

Run them from the repository root:

```sh
node apps/cli/src/bin.ts mapping test docs/guide/mappings/recipes/counters
```

Back to [mappings](../../index.md#cookbook).
