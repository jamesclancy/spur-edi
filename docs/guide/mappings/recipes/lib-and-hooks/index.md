# Recipe: shared modules and hooks

Helpers used by several mappings live in shared `@lib` modules. Hooks are small scripts that run at
fixed points outside a mapping: they name outbound files, filter outbound legs and override
envelope fields. Both are TypeScript, and both stay code in the studio.

The recipe is the folder `docs/guide/mappings/recipes/lib-and-hooks/`:
the mapping, its `mapping.json`, and one folder per test case under `cases/`.

## The shared module

```ts file=lib/text.ts
// Shared helpers, imported as '@lib/text' by mappings and hooks alike. Bundled in at compile time.

/** Item codes arrive as ' widget 9 ' or 'Widget-9'; we store 'WIDGET-9'. */
export function itemCode(raw: string | null): string {
  return (raw ?? '').trim().toUpperCase().replace(/\s+/g, '-');
}

/** Letters, digits, dots and dashes only, so the text is safe in a file name. */
export function fileSafe(text: string): string {
  return text.replace(/[^A-Za-z0-9.-]+/g, '-');
}
```

## The mapping

```ts file=mapping.ts
import { itemCode } from '@lib/text';
import { defineMapping } from '@spur/mapping-sdk';

export default defineMapping({
  from: { editype: 'csv', messageType: 'acme_order_v1' },
  to: { editype: 'json', messageType: 'acme_order_v1' },
  map(inn, ctx) {
    const orderNumber = inn.require('ORDER/HDR', 'orderNumber');
    ctx.setBusinessRef(orderNumber);
    const out = ctx.newDoc();
    out.set('header', {
      orderNumber,
      orderDate: ctx.fmt.date(inn.require('ORDER/HDR', 'orderDate'), 'CCYYMMDD', 'ISO'),
      buyer: { id: ctx.partners.from.code },
    });
    for (const lin of inn.all('ORDER/LIN')) {
      out.add('lines').add('line', {
        lineNumber: lin.get('lineNumber'),
        item: itemCode(lin.get('item')),
        quantity: lin.get('quantity'),
      });
    }
    return out;
  },
});
```

`@lib/text` is the tenant's shared module `text`. It is bundled into the mapping when the mapping
is compiled, so a published mapping version keeps the module text it was published with. In a
test folder, `lib/text.ts` is `@lib/text`.

## An outbound file name hook

```ts file=hooks/filename/hook.ts
import { fileSafe } from '@lib/text';
import { defineHook } from '@spur/mapping-sdk';

// Outbound file name: ORDER_<partner>_<business reference>.json, or the artifact id without one.
export default defineHook({
  kind: 'outboundFilename',
  filename(file, ctx) {
    const ref = file.businessRef ?? file.artifactId.slice(0, 8);
    return `ORDER_${ctx.partners.to.code}_${fileSafe(ref)}.json`;
  },
});
```

An outbound channel names it in its settings, as `filenameHook: { mapping: "<code>" }`. The hook
gets what is known about the file: its editype and message type, artifact id, control and business
references, the `filenameHint` from `ctx.emit` and the channel template's name. It returns the
file name.

## A route filter hook

```ts file=hooks/eu-only/hook.ts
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
```

A route names it for one outbound leg, in `route.settings.outboundLegFilters`, as
`{ seq: <leg>, hook: { mapping: "<code>" } }`. The document goes to that leg only when `matches`
returns `true`.

## What hooks may do

- There are three kinds: `outboundFilename`, `routeFilter` and `envelopeOverride`. An envelope
  override returns field values by address, such as `UNB.S002.0004`, and only for addresses the
  envelope profile lists in `overridableFields`.
- A hook is stored and published like a mapping, and settings name it by mapping code. The latest
  published version runs.
- Hooks run in the same sandbox, with the same limits, but read only: they can read code lists,
  state and the run clock, log and fail. Counters, state writes, `emit`, `chain` and `skip` are not
  available.
- Each hook folder here holds its test cases in `hook.json`, which the guide's tests run. The
  `spur mapping test` command runs the mapping's cases only.

## Test cases

| Case | What it shows |
| --- | --- |
| `clean-codes` | Item codes are already clean. |
| `messy-codes` | Item codes with spaces and lower case are normalised by `@lib/text`. |

Run them from the repository root:

```sh
node apps/cli/src/bin.ts mapping test docs/guide/mappings/recipes/lib-and-hooks
```

Back to [mappings](../../index.md#cookbook).
