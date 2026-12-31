# Mappings

A mapping turns one parsed document into the documents you send. It is a TypeScript module written
against the mapping SDK, `@spur/mapping-sdk`. This page explains how a mapping runs and what it may
do. The [cookbook](#cookbook) below has a worked, tested recipe for each common task, and
[the visual canvas](visual.md) explains the Visual tab of the mapping studio.

## How a mapping runs

```ts
import { defineMapping } from '@spur/mapping-sdk';

export default defineMapping({
  from: { editype: 'csv', messageType: 'acme_order_v1' },
  to: { editype: 'json', messageType: 'acme_order_v1' },
  map(inn, ctx) {
    const out = ctx.newDoc();
    out.set('header', { orderNumber: inn.require('ORDER/HDR', 'orderNumber') });
    return out;
  },
});
```

1. Spur parses the incoming file with the grammar of the `from` message type. The result is a tree
   of records and groups: `inn`, the input `Doc`.
2. `map(inn, ctx)` runs once per document. It reads the input by path (`inn.one`, `inn.all`,
   `inn.value`, `inn.require`, `inn.decimal`, `inn.count`) and builds output trees with
   `ctx.newDoc()`, `set` and `add`. Paths are grammar group and record names joined by `/`, with
   optional filters and indexes: `ORDER/LIN`, `ORDER/LIN[2]`, `ORDER/LIN[item=WIDGET-9]`,
   `ORDER[last]/HDR`.
3. Its result is what the route sends: a returned `Doc` or array of `Doc`s, and each document
   passed to `ctx.emit`. Returning nothing is allowed. `ctx.chain` runs a document through another
   translation instead of sending it.
4. Spur writes each output tree with the grammar of its message type.

`ctx` holds everything else the mapping may use: the route code, the sending and receiving
partners, the envelope, code lists, counters, the state store, logging, formatting helpers,
`now()`, `skip` and `fail`. The full contract is `packages/mapping-sdk/index.d.ts`.

A mapping may import only `@spur/mapping-sdk` and your shared modules under `@lib/`, which are
bundled in when the mapping is compiled. Any other import fails to compile.

## Limits

Each document runs in a fresh sandbox context with these limits:

| Limit | Value | When exceeded |
| --- | --- | --- |
| Memory per document (`memoryBytes`) | 64 MB | `MAPPING_MEMORY` |
| CPU time per document (`cpuMillis`) | 5 seconds | `MAPPING_TIMEOUT` |
| Stack (`stackBytes`) | 1 MB | `MAPPING_MEMORY` |
| Output documents (`maxOutputDocuments`) | 10,000 | `MAPPING_LIMIT` |
| Chain depth (`maxChainDepth`) | 5 | `MAPPING_LIMIT` |
| State writes (`maxStateWrites`) | 1,000 | `MAPPING_LIMIT` |
| Side-effect items committed (`sideEffectItems`) | 100 | `MAPPING_LIMIT` |
| Mapping source size (`sourceBytes`) | 1 MB | the mapping does not compile |
| One state value, serialised (`stateValueBytes`) | 64 KB | `MAPPING_ERROR` |
| Log entries (`logEntries`) | 1,000 | later entries are dropped, and one warning counts them |

- The memory limit can be raised per tenant, up to 256 MB.
- CPU time is the mapping's own time. Time spent waiting for a processor or for a code list,
  counter or state read is not charged.
- Side-effect items are what one document commits at once: one per state key written (several
  writes to one key count once), one per counter call and one per counter. The documents of a
  chain share the 100. Over 100, nothing the document did is committed.

## Determinism and side effects

The same input, the same configuration versions and the same run clock produce byte-identical
output. To make that hold, the sandbox has no network, timers, file system, environment, `process`
or `WebAssembly`. `Date` reads the run clock, and `Math.random` is seeded for each document.
`ctx.now()` returns the run clock as an ISO instant.

Counter numbers and state writes are buffered. They commit together when the document succeeds,
and they are dropped when it fails, so a failed document leaves no trace in the state store. A
retried document gets the same counter numbers it got the first time.

## When a mapping stops

| What happens | Result |
| --- | --- |
| `return ctx.skip(reason)` | The input is marked discarded with the reason; nothing is sent. |
| `return ctx.fail(code, message)` | `MAPPING_FAILED` with your own code, for alerts and search. |
| `inn.require` finds no value | `FIELD_MISSING`, naming the path and field. |
| The script throws, or `ctx.codes.require` misses | `MAPPING_ERROR` |
| A limit is exceeded | `MAPPING_MEMORY`, `MAPPING_TIMEOUT` or `MAPPING_LIMIT` |

An error thrown in the script points to the TypeScript file, line and column where it happened,
not the compiled JavaScript. The console shows that place next to the error.

`skip` and `fail` never return. TypeScript only knows that when `ctx` has an explicit type, so
write `return ctx.fail(...)` to end the branch.

## Versions, test cases and publishing

- A mapping has a draft and published versions. A published version never changes. Rules use the
  latest published version unless they pin one, and each translated document records the version
  that made it.
- A test case holds an input file, a context fixture and an expected output. The fixture sets what
  `ctx` returns: the route code, the partners, the envelope, the run clock, code lists, counter
  start values and state entries. It can also expect a skip or a fail with a code instead of an
  output.
- The expected file holds every output document in order, the returned ones first, then the
  emitted ones. Several documents go in the way their format holds several, such as a JSON array.
  A case that expects a skip or a fail has no expected file.
- Saving runs the test cases and shows a structural diff for each failing case. Publishing is
  blocked while any case fails, unless an admin overrides it with a recorded reason.
- The command line runs the same test cases on a local folder, for CI. Each recipe below is such a
  folder:

  ```sh
  node apps/cli/src/bin.ts mapping test docs/guide/mappings/recipes/header-and-lines
  ```

## Grammar hints and types in the editor

The mapping studio's editor knows the grammars of the mapping's `from` and `to` message types:

- Path and field completion come from TypeScript types generated from the grammars. A path or field
  the grammar does not have fails the type check.
- Hovering a node in the input or output tree, or a path or field in the code, shows its title,
  usage, description, example, code meanings and partner notes. Completion lists show the same
  text.
- Partner notes come from grammar overlays, which add documentation without changing the
  structure. The editor shows which layer each note came from.

## Cookbook

Each recipe is a real mapping in `docs/guide/mappings/recipes/<name>/`, with its test cases. The
guide's tests type-check every recipe against the SDK, run its cases, and check that the page
shows the recipe file unchanged. Recipes use the invented `acme_order_v1` sample grammars, or a small grammar written
for the recipe.

- [Header and line loops](recipes/header-and-lines/index.md): read the header once and write a
  line for each input line.
- [Required fields and defaults](recipes/required-and-defaults/index.md): `require` against
  `value` with a fallback.
- [Dates, times and decimals](recipes/dates-and-decimals/index.md): `fmt.date`, the run clock and
  `Decimal` amounts.
- [Code list lookups](recipes/code-lists/index.md): translate codes, and decide what an unknown
  code means.
- [Numbers from counters](recipes/counters/index.md): your own document numbers, reset each year.
- [Remembering values in the state store](recipes/state-store/index.md): catch duplicate orders.
- [One input, several outputs](recipes/split-by-partner/index.md): split a file and choose the
  receiving partner of each document.
- [Skipping and failing](recipes/skip-and-fail/index.md): discard test orders, fail with your own
  code.
- [Chaining](recipes/chaining/index.md): normalise once, then run the result through another
  translation.
- [Shared modules and hooks](recipes/lib-and-hooks/index.md): `@lib` modules, an outbound file
  name hook and a route filter hook.
