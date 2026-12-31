# Recipe: skipping and failing

Not every input should become output. `ctx.skip` discards an input on purpose, and `ctx.fail` stops
it with a code you choose, so the console, alerts and search can tell your rules apart.

The recipe is the folder `docs/guide/mappings/recipes/skip-and-fail/`:
the mapping, its `mapping.json`, and one folder per test case under `cases/`.

## The mapping

```ts file=mapping.ts
import { defineMapping } from '@spur/mapping-sdk';

export default defineMapping({
  from: { editype: 'csv', messageType: 'acme_order_v1' },
  to: { editype: 'json', messageType: 'acme_order_v1' },
  map(inn, ctx) {
    const orderNumber = inn.require('ORDER/HDR', 'orderNumber');
    // skip: nothing is sent and the input is marked discarded, with the reason.
    if (orderNumber.startsWith('TEST-')) return ctx.skip(`${orderNumber} is a test order`);
    const out = ctx.newDoc();
    out.set('header', {
      orderNumber,
      orderDate: ctx.fmt.date(inn.require('ORDER/HDR', 'orderDate'), 'CCYYMMDD', 'ISO'),
    });
    const count = inn.count('ORDER/LIN');
    for (let i = 1; i <= count; i++) {
      const quantity = inn.decimal(`ORDER/LIN[${i}]`, 'quantity');
      // fail: the document stops with MAPPING_FAILED and your own code, for alerts and search.
      if (!quantity || quantity.isZero()) {
        return ctx.fail('ZERO_QUANTITY', `line ${i} of ${orderNumber} orders nothing`);
      }
      out.add('lines').add('line', {
        lineNumber: inn.value(`ORDER/LIN[${i}]`, 'lineNumber'),
        item: inn.value(`ORDER/LIN[${i}]`, 'item'),
        quantity,
      });
    }
    return out;
  },
});
```

## How it works

- `ctx.skip(reason)` ends the mapping and marks the input discarded with the reason. Nothing is
  sent.
- `ctx.fail(code, message)` ends it with `MAPPING_FAILED` and your code, here `ZERO_QUANTITY`.
  Codes are yours to choose; keep them stable, because alerts and searches use them.
- Neither returns. Write `return ctx.skip(...)` and `return ctx.fail(...)`, so TypeScript knows the
  branch ends.
- Unlike `ctx.fail`, an exception thrown by the script is `MAPPING_ERROR`: use it for bugs, not
  for business rules.
- In a test case, `expect` in `ctx.json` says the case should skip, or fail with a given code, and
  the case has no expected file.

## Test cases

| Case | What it shows |
| --- | --- |
| `order` | A normal order is translated. |
| `test-order` | An order number starting with `TEST-` is skipped. |
| `zero-quantity` | A line with quantity 0 fails with `ZERO_QUANTITY`. |

Run them from the repository root:

```sh
node apps/cli/src/bin.ts mapping test docs/guide/mappings/recipes/skip-and-fail
```

Back to [mappings](../../index.md#cookbook).
