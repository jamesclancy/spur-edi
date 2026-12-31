# Recipe: code list lookups

Partners use their own codes for items, units and parties. Code lists hold the translation in
configuration, so a new code is a data change, not a new mapping version. A code list has a key and
named value columns; you manage it in the console or import it from CSV.

The recipe is the folder `docs/guide/mappings/recipes/code-lists/`:
the mapping, its `mapping.json`, and one folder per test case under `cases/`.

## The mapping

```ts file=mapping.ts
import { defineMapping } from '@spur/mapping-sdk';

export default defineMapping({
  from: { editype: 'csv', messageType: 'acme_order_v1' },
  to: { editype: 'json', messageType: 'acme_order_v1' },
  map(inn, ctx) {
    const out = ctx.newDoc();
    out.set('header', {
      orderNumber: inn.require('ORDER/HDR', 'orderNumber'),
      orderDate: ctx.fmt.date(inn.require('ORDER/HDR', 'orderDate'), 'CCYYMMDD', 'ISO'),
      // require: every partner has an account number; a miss stops the document (MAPPING_ERROR).
      buyer: { id: ctx.codes.require('ACCOUNTS', ctx.partners.from.code, 'account') },
    });
    for (const lin of inn.all('ORDER/LIN')) {
      const theirs = lin.get('item') ?? '';
      // lookup: a miss is null, so the mapping decides what an unknown code means.
      const ours = ctx.codes.lookup('ITEM_XREF', theirs, 'ourItem');
      if (ours === null) ctx.log.warn('item not in ITEM_XREF, sent as received', { item: theirs });
      out.add('lines').add('line', {
        lineNumber: lin.get('lineNumber'),
        item: ours ?? theirs,
        quantity: lin.get('quantity'),
      });
    }
    return out;
  },
});
```

## How it works

- `ctx.codes.lookup(list, key, column)` returns the value in that column, or `null` when the key
  is not in the list. Without a column, the list's first value column is used.
- `ctx.codes.require(list, key, column)` is the same, but a missing key stops the document with
  `MAPPING_ERROR` naming the list and the key. Use it when a miss means the configuration is
  wrong.
- `ctx.codes.reverse(list, value, column)` goes the other way, from a value back to its key.
- What an unknown code means is the mapping's decision. Here an unknown item is sent as received
  and logged; you could also `ctx.fail` with your own code.
- Code lists ship in the configuration snapshot, so a running translation sees one consistent
  version of every list. An edit applies to documents translated after it.
- A grammar field can also name a code list, so the parser checks its values; see
  [getting grammars](../../../grammars/index.md).
- In a test case the fixture holds the code lists inline, under `codeLists` in `ctx.json`.

## Test cases

| Case | What it shows |
| --- | --- |
| `known-items` | Both items are in `ITEM_XREF`; the buyer's account comes from `ACCOUNTS`. |
| `unknown-item` | One item is not in the list: it is sent as received. |

Run them from the repository root:

```sh
node apps/cli/src/bin.ts mapping test docs/guide/mappings/recipes/code-lists
```

Back to [mappings](../../index.md#cookbook).
