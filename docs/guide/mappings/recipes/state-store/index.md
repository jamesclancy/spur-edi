# Recipe: remembering values in the state store

The state store keeps small JSON values between documents, such as the last despatch advice number
per order, or the orders already received. This recipe skips an order that was received before.

The recipe is the folder `docs/guide/mappings/recipes/state-store/`:
the mapping, its `mapping.json`, and one folder per test case under `cases/`.

## The mapping

```ts file=mapping.ts
import { defineMapping } from '@spur/mapping-sdk';

interface Seen {
  firstSeen: string;
  lines: number;
}

const NINETY_DAYS = 90 * 24 * 60 * 60;

export default defineMapping({
  from: { editype: 'csv', messageType: 'acme_order_v1' },
  to: { editype: 'json', messageType: 'acme_order_v1' },
  map(inn, ctx) {
    const orderNumber = inn.require('ORDER/HDR', 'orderNumber');
    const key = `${ctx.partners.from.code}:${orderNumber}`;
    // State is read from the store; a write is buffered and commits only if the document succeeds.
    const seen = ctx.state.get<Seen>('orders-seen', key);
    if (seen) return ctx.skip(`order ${orderNumber} was already received on ${seen.firstSeen}`);
    const lines = inn.all('ORDER/LIN');
    ctx.state.set(
      'orders-seen',
      key,
      { firstSeen: ctx.now(), lines: lines.length } satisfies Seen,
      { ttlSeconds: NINETY_DAYS },
    );
    const out = ctx.newDoc();
    out.set('header', {
      orderNumber,
      orderDate: ctx.fmt.date(inn.require('ORDER/HDR', 'orderDate'), 'CCYYMMDD', 'ISO'),
    });
    for (const lin of lines) {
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

- `ctx.state.get<T>(namespace, key)` returns the stored value or `null`. The type argument only
  tells TypeScript what you stored; it is not checked.
- `ctx.state.set(namespace, key, value, { ttlSeconds })` stores a JSON value of at most 64 KB
  serialised. With `ttlSeconds` the entry expires after that many seconds; `ctx.state.delete`
  removes it.
- Writes are buffered: they commit only when the document succeeds, together with its counter
  numbers. A failed document leaves the store as it was.
- A document's own writes are visible to its later `get` calls. Several writes to one key count as
  one of the 100 side-effect items.
- Namespaces and keys are at most 512 bytes each and must not contain `#` or `@`.
- In a test case, `state` in `ctx.json` holds the entries the store starts with.

## Test cases

| Case | What it shows |
| --- | --- |
| `first-time` | The order is new: it is translated and remembered. |
| `duplicate` | The store already holds the order: the input is skipped. |

Run them from the repository root:

```sh
node apps/cli/src/bin.ts mapping test docs/guide/mappings/recipes/state-store
```

Back to [mappings](../../index.md#cookbook).
