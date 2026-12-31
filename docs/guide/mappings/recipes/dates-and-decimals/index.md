# Recipe: dates, times and decimals

Dates change format between partners, timestamps come from the run clock, and amounts must be
exact. This recipe writes a JSON invoice, `json/cookbook_invoice_v1`, a small grammar written for
the recipe and kept in its `grammars/` folder.

The recipe is the folder `docs/guide/mappings/recipes/dates-and-decimals/`:
the mapping, its `mapping.json`, and one folder per test case under `cases/`.

## The mapping

```ts file=mapping.ts
import { type Decimal, defineMapping } from '@spur/mapping-sdk';

export default defineMapping({
  from: { editype: 'csv', messageType: 'acme_order_v1' },
  to: { editype: 'json', messageType: 'cookbook_invoice_v1' },
  map(inn, ctx) {
    const out = ctx.newDoc();
    // The run clock: ctx.now() is an ISO instant, the same on every retry of the document.
    const now = ctx.now();
    const header = out.set('header', {
      orderNumber: inn.require('ORDER/HDR', 'orderNumber'),
      orderDate: ctx.fmt.date(inn.require('ORDER/HDR', 'orderDate'), 'CCYYMMDD', 'ISO'),
      issuedAt: now,
      issuedStamp: ctx.fmt.date(now.slice(0, 16), 'ISO', 'CCYYMMDDHHmm'),
    });
    let total: Decimal | null = null;
    const lines = inn.count('ORDER/LIN');
    for (let i = 1; i <= lines; i++) {
      const lin = `ORDER/LIN[${i}]`;
      // Doc.decimal reads a field as a Decimal; never do amounts with number.
      const quantity = inn.decimal(lin, 'quantity');
      const unitPrice = inn.decimal(lin, 'unitPrice');
      const amount = quantity && unitPrice ? quantity.times(unitPrice).toDecimalPlaces(2) : null;
      if (amount) total = total ? total.plus(amount) : amount;
      else ctx.log.warn('line without a unit price', { line: i });
      out.add('lines').add('line', {
        lineNumber: inn.value(lin, 'lineNumber'),
        item: inn.value(lin, 'item'),
        quantity,
        unitPrice: ctx.fmt.decimal(inn.value(lin, 'unitPrice'), 2),
        amount: amount?.toFixed(2),
      });
    }
    if (total) header.set('total', total.toFixed(2));
    return out;
  },
});
```

## How it works

- `ctx.fmt.date(value, from, to)` converts between date formats written in the grammar format
  language (`CCYY`, `YY`, `MM`, `DD`, `HH`, `mm`, `SS`), plus `ISO` for `CCYY-MM-DD[THH:mm[:SS]]`.
  `null` gives `null`; a value that does not match `from` stops the document with `MAPPING_ERROR`.
- `ctx.now()` is the run clock as an ISO instant, such as `2026-12-31T15:30:00.000Z`. It is the
  same on every retry of the document, so the output stays reproducible. Never read the time any
  other way.
- `inn.decimal(path, field)` reads a field as a `Decimal`. `times`, `plus` and
  `toDecimalPlaces(2)` are exact; `toFixed(2)` writes two decimal places. Never do amounts with
  `number`: `0.1 + 0.2` is not `0.3`.
- `ctx.fmt.decimal(value, places)` rounds a text value half up: `12.5` becomes `12.50`.
- `DocNode` has no `decimal` method, so this mapping loops over line numbers and reads each line
  with an index path, `ORDER/LIN[1]`, `ORDER/LIN[2]` and so on.
- `out.set` returns the header node, so the total can be set on it after the loop.

## Test cases

| Case | What it shows |
| --- | --- |
| `priced` | Two priced lines: `2.5 × 0.33` rounds to `0.83`, and the total is `50.83`. |
| `unpriced-line` | A line without a unit price gets no amount, is left out of the total and logs a warning. |

Run them from the repository root:

```sh
node apps/cli/src/bin.ts mapping test docs/guide/mappings/recipes/dates-and-decimals
```

Back to [mappings](../../index.md#cookbook).
