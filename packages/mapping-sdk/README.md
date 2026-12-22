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
  and decimal modules and decimal.js bundled into one classic script for the prelude slot of the
  QuickJS sandbox (`@spur/script-runtime`), which evaluates it in every context before the
  mapping.
- `@spur/mapping-sdk/runtime` exports the same runtime for Node: `runMapping`, `createDoc`,
  `defineMapping` and `Decimal`, for the conformance suite and the test bench.

The public `@spur/mapping-sdk` entry still throws `INTERNAL` outside the sandbox. `pnpm build`
compiles the runtime and writes the prelude (`scripts/build-prelude.ts`). The conformance suite in
`test/conformance` is one table of cases with expected results; every case runs in Node and in
the sandbox, and the two must give byte-identical results.

Nested `Fields` write only what the tree model holds: `{ buyer: { id } }` writes the composite
`buyer.id`, a list of values writes a repeat list, a list of objects writes composite repeats.
Deeper nesting is a `MAPPING_ERROR` (Q-238).

## What the sandbox forbids

A mapping runs with only the SDK in scope. There is no `fetch` or other network access, no timers,
no `process`, no file system, no `WebAssembly` and no environment variables. `Date` and
`Math.random` are replaced with the run clock and a seeded generator, so the same input always
produces the same output. The only imports allowed are `@spur/mapping-sdk` and your tenant's
shared modules under `@lib/*`.
