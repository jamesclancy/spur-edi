# Recipe: required fields and defaults

Some values must be there, and a document without them should stop. Others are optional and take a
default. `inn.require` and `inn.value` make the difference explicit.

The recipe is the folder `docs/guide/mappings/recipes/required-and-defaults/`:
the mapping, its `mapping.json`, and one folder per test case under `cases/`.

## The mapping

```ts file=mapping.ts
import { defineMapping } from '@spur/mapping-sdk';

export default defineMapping({
  from: { editype: 'csv', messageType: 'acme_order_v1' },
  to: { editype: 'json', messageType: 'acme_order_v1' },
  map(inn, ctx) {
    // require: no value stops the document with FIELD_MISSING, naming the path and the field.
    const orderNumber = inn.require('ORDER/HDR', 'orderNumber');
    // value: no value is null, so a default can take its place.
    const buyerName = inn.value('ORDER/HDR', 'buyer.name') ?? ctx.partners.from.name;
    const out = ctx.newDoc();
    out.set('header', {
      orderNumber,
      orderDate: ctx.fmt.date(inn.require('ORDER/HDR', 'orderDate'), 'CCYYMMDD', 'ISO'),
      buyer: { id: ctx.partners.from.code, name: buyerName },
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

- `inn.require(path, field)` returns the value, or stops the document with `FIELD_MISSING`, naming
  the path and the field. Use it for values without which the output means nothing.
- `inn.value(path, field)` returns the value or `null`, so `??` supplies a default. Here a missing
  buyer name falls back to the partner's name from configuration.
- `??` replaces only `null` and `undefined`. Use `||` if an empty text should also take the
  default.
- In output fields, `null` clears a field and `undefined` leaves it unset.
- A value the grammar marks mandatory never reaches the mapping missing: the file fails to parse
  first. `require` is for values the grammar allows to be empty but your partner agreement does
  not.

## Test cases

| Case | What it shows |
| --- | --- |
| `complete` | Every value is present. |
| `no-buyer` | The optional buyer is missing, so the partner's name is used. |

Run them from the repository root:

```sh
node apps/cli/src/bin.ts mapping test docs/guide/mappings/recipes/required-and-defaults
```

Back to [mappings](../../index.md#cookbook).
