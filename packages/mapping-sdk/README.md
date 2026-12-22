# @spur/mapping-sdk

The types every Spur mapping is written against. `index.d.ts` is the whole API; it is frozen after
Phase 0, and `etc/mapping-sdk.api.md` records it. The real module is supplied by the mapping
sandbox at run time. Importing this package anywhere else and calling it throws an `INTERNAL`
error.

## Writing a mapping

```ts
import { defineMapping } from '@spur/mapping-sdk';

export default defineMapping({
  from: { editype: 'edifact', messageType: 'ORDERS_D96A' },
  to: { editype: 'json', messageType: 'acme_order_v1' },
  map(inn, ctx) {
    const out = ctx.newDoc();
    out.set('order', { number: inn.require('BGM', '1004') });
    return out;
  },
});
```

What the SDK offers:

- `defineMapping` declares the source and target message types and the `map` function.
- `Doc` reads and builds document trees by path (`one`, `all`, `count`, `value`, `require`,
  `decimal`, `add`, `set`, `remove`); `DocNode` is one record in a tree.
- `MapContext` gives you route, partner and envelope details, new and emitted documents, chaining,
  code lists, counters, state, logging, formatting helpers, `now()` (the run clock as an ISO
  string), `skip` and `fail`.
- `Decimal` for quantities and amounts; never do money arithmetic with `number`.
- Typed paths: once grammar types for a message type are installed, a wrong path or field fails
  type-checking. Message types without grammar types accept any string.

`skip` and `fail` never return. TypeScript narrows on them only when the `ctx` parameter has an
explicit type, so write `if (!qty) return ctx.fail(...)` to end the branch.

## The runtime

The SDK runtime (`src/runtime`, WP-203) implements `defineMapping`, `Doc`, `DocNode`, `Decimal` and
the context core over the edi-core tree and path engine. It is plain code with no I/O and runs
unchanged in two places:

- `@spur/mapping-sdk/sandbox-prelude` exports `SANDBOX_PRELUDE`, the runtime, the edi-core path
  and decimal modules, the grammar format language and decimal.js bundled into one classic script for the prelude slot of the
  QuickJS sandbox (`@spur/script-runtime`), which evaluates it in every context before the
  mapping.
- `@spur/mapping-sdk/runtime` exports the same runtime for Node: `runMapping`, `createDoc`,
  `defineMapping` and `Decimal`, for the conformance suite and the test bench.

The public `@spur/mapping-sdk` entry still throws `INTERNAL` outside the sandbox. `pnpm build`
compiles the runtime and writes the prelude (`scripts/build-prelude.ts`). The conformance suite in
`test/conformance` is one table of cases with expected results; every case runs in Node and in
the sandbox, and the two must give byte-identical results.

The context services (WP-204) call the host only through the sandbox bridge, and every write is
buffered for the translate stage to commit (REQ-SCR-006):

- `ctx.codes.lookup`, `reverse` and `require` read the tenant's code lists; without a column the
  list's first value column is used. A miss is `null`; `require` on a miss is `MAPPING_ERROR`
  naming the list and key (Q-228).
- `ctx.counters.next(key, { pad, reset })` gives the same numbers when a document is retried
  (REQ-SCR-007). `reset: 'daily'` and `'yearly'` count under `key@CCYYMMDD` and `key@CCYY` from
  the run clock's date, so each day or year starts again at 1. The host adds the suffix; a key
  must not contain `#` or `@` (Q-240). `pad` left-pads with zeros.
- `ctx.state.get` sees the document's own writes first. `set` and `delete` are buffered, the last
  write per key wins; a value over 64 KB serialized is `MAPPING_ERROR` (REQ-ST-001). Namespaces
  and keys, like counter keys, are at most 512 UTF-8 bytes without `#` or `@`.
- `ctx.log.info` and `warn` go to `ScriptResult.logs`; `ctx.now()` is the run clock.
- `ctx.fmt.date(v, from, to)` uses the grammar format language (`CCYY`, `YY`, `MM`, `DD`, `HH`,
  `mm`, `SS`, `dd`, `[optional parts]`) plus `ISO` for `CCYY-MM-DD[THH:mm[:SS]]`; `null` gives
  `null`, a value that does not match `from` is `MAPPING_ERROR`. `fmt.decimal(v, places)` rounds
  half up with decimal.js. `fmt.pad(v, len, ch = ' ', side = 'left')` never truncates (Q-231).
- Hooks get the same functions, but a counter allocation or state write ends the run with
  `MAPPING_ERROR` (REQ-SCR-012).

Nested `Fields` write only what the tree model holds: `{ buyer: { id } }` writes the composite
`buyer.id`, a list of values writes a repeat list, a list of objects writes composite repeats.
Deeper nesting is a `MAPPING_ERROR` (Q-238).

## What the sandbox forbids

A mapping runs with only the SDK in scope. There is no `fetch` or other network access, no timers,
no `process`, no file system, no `WebAssembly` and no environment variables. `Date` and
`Math.random` are replaced with the run clock and a seeded generator, so the same input always
produces the same output. The only imports allowed are `@spur/mapping-sdk` and your tenant's
shared modules under `@lib/*`.
