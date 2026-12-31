# Recipe: header and line loops

The most common shape: read the header record once, then write one output line for each input
line. The input is the invented CSV order `csv/acme_order_v1` (an `HDR` line, then `LIN` lines);
the output is the JSON order `json/acme_order_v1`.

The recipe is the folder `docs/guide/mappings/recipes/header-and-lines/`:
the mapping, its `mapping.json`, and one folder per test case under `cases/`.

## The mapping

```ts file=mapping.ts
import { defineMapping } from '@spur/mapping-sdk';

// One CSV order (an HDR line, then LIN lines) to the JSON order: the header once, a line per LIN.
export default defineMapping({
  from: { editype: 'csv', messageType: 'acme_order_v1' },
  to: { editype: 'json', messageType: 'acme_order_v1' },
  map(inn, ctx) {
    const out = ctx.newDoc();
    const hdr = inn.one('ORDER/HDR');
    if (!hdr) return ctx.fail('NO_HEADER', 'the file holds no HDR line');
    out.set('header', {
      orderNumber: hdr.get('orderNumber'),
      orderDate: ctx.fmt.date(hdr.get('orderDate'), 'CCYYMMDD', 'ISO'),
      buyer: { id: ctx.partners.from.code, name: hdr.get('buyer.name') },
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

- `inn.one('ORDER/HDR')` returns the first matching record, or `null`. `ORDER` is the grammar's
  group for one order and `HDR` its header record.
- `inn.all('ORDER/LIN')` returns every line record in order. `lin.get('item')` reads a field of
  that record; `buyer.name` addresses one part of the composite `buyer` field.
- `out.set('header', {...})` creates the output header, or updates it if it already exists.
  Nested objects such as `buyer: { id, name }` write composite fields.
- `out.add('lines').add('line', {...})` adds one entry to the `lines` array for each input line.
  `add` creates the missing parent groups.
- `ctx.fmt.date(value, 'CCYYMMDD', 'ISO')` turns `20261221` into `2026-12-21`.
- `ctx.partners.from.code` is the sending partner the route resolved.

## Test cases

| Case | What it shows |
| --- | --- |
| `two-lines` | A header with the buyer's name and city, and two lines. |
| `no-buyer-city` | The optional city and unit price are missing; the output is the same shape. |

Run them from the repository root:

```sh
node apps/cli/src/bin.ts mapping test docs/guide/mappings/recipes/header-and-lines
```

Back to [mappings](../../index.md#cookbook).
