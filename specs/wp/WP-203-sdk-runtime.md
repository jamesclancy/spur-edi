# WP-203: In-sandbox SDK runtime (Doc, DocNode)
Phase: P2 · Packages: packages/mapping-sdk (runtime only; index.d.ts stays frozen), packages/script-runtime (loading the real prelude) · Depends on: WP-101, WP-103, WP-202, WP-007, WP-106
Requirements: REQ-SCR-005, REQ-SCR-002, REQ-SCR-009, REQ-CON-005; section 10 SDK contract (`defineMapping`, `Doc`, `DocNode`, `Decimal`, and the `MapContext` members listed below); section 9 tree model and paths; Q-029, Q-122

## Goal
The real `@spur/mapping-sdk` runtime exists as plain JavaScript that runs inside the sandbox (REQ-SCR-005) and, unchanged, in Node. It implements `defineMapping`, `Doc` and `DocNode` over the edi-core tree and path engine, `Decimal` over decimal.js, and the parts of `MapContext` that need no host service: `route`, `partners`, `envelope`, `newDoc`, `emit`, `chain`, `setBusinessRef`, `skip` and `fail`. It is bundled into the prelude the WP-202 host loads into every context. One SDK conformance suite runs the same cases in Node and in the sandbox and gets identical results. Code lists, counters, state, `log`, `now` and `fmt` are WP-204.

## Inputs
- Section 10 contract: `packages/mapping-sdk/index.d.ts` (frozen; implement it, never edit it). REQ-SCR-005.
- WP-101: edi-core tree (`Node`, `parseTree`, `cloneTree`, `treeEquals`) and path engine (`select`, `selectOne`, `count`, `getField`, `setField`, `addPath`, `setPath`, `removePath`), with the Q-029 semantics.
- WP-103: decimal handling (`Decimal` from decimal.js, `parseR`, `parseN`).
- WP-106 and Q-122: schemaless JSON trees (`#types`, `#item`, reserved `#` names) that mappings may read.
- WP-202: the prelude interface, bundle ABI evaluation, outcome mapping, limits.
- WP-007: the placeholder `index.js` that throws `INTERNAL` outside the sandbox, and its README promise.

- Review follow-up from WP-202 (#118): local time inside the sandbox follows the host time
  zone (`getHours()` gave the host's hour). REQ-SCR-009 needs determinism, so this package
  makes every local-time `Date` method behave as UTC inside the sandbox, with a test that runs
  under a non-UTC `TZ`. It must land before the WP-205 test bench.

## Deliverables
- `packages/mapping-sdk/src/runtime/` (plain TypeScript compiled to JavaScript, no I/O, REQ-CON-002):
  - `createDoc(tree, editype, messageType)` implementing `Doc`: `one`, `all`, `count`, `value`, `require` (throws a `FIELD_MISSING` error the host maps to the `FIELD_MISSING` outcome), `decimal` (a `Decimal`, or `null` when absent; an unparseable value throws `MAPPING_ERROR`), `add` (creates missing parent groups), `set` (first match or create), `remove` (count removed).
  - `DocNode` over one tree node: `rec`, `get`, `set` (accepts `string`, `number`, `Decimal`, `null`; `null` clears), `one`, `all`, `add`, `remove`. Numbers and decimals are written as their canonical decimal text, never through float arithmetic (REQ-CON-005).
  - `Fields` handling for `add` and `set`, including nested objects and arrays for JSON and XML targets (Q-014).
  - `defineMapping` returning its argument after a shape check.
  - The context core: read-only `route`, `partners`, `envelope` from `ScriptContextData`; `newDoc(target?)` (defaults to the mapping's `to`); `emit(doc, opts)`; `chain(doc, opts)`; `setBusinessRef`; `skip(reason)` and `fail(code, message)`, which end the run with the matching outcome.
  - The prelude entry for WP-202: build the input `Doc` from the input JSON, run `map`, collect returned documents (`void`, one `Doc` or `Doc[]`), emitted and chained documents and the business reference, and serialize them as JSON once.
- A build step that bundles the runtime, the needed edi-core tree and path modules and decimal.js into one prelude script, exported from a separate entry (for example `@spur/mapping-sdk/sandbox-prelude`). The public `@spur/mapping-sdk` entry keeps throwing `INTERNAL` outside the sandbox, as WP-007 and the README promise. A Node entry (for example `@spur/mapping-sdk/runtime`) exposes the same runtime for the conformance suite and the test bench.
- `packages/script-runtime`: loads the real prelude by default instead of the WP-202 test prelude. The prelude is evaluated once per context; if the session can cache compiled prelude bytecode safely, it may.
- `packages/mapping-sdk/package.json`: runtime dependencies `@spur/edi-core` (workspace) and `decimal.js` (already approved, section 5); the API report stays unchanged.
- The SDK conformance suite `packages/mapping-sdk/test/conformance/`: table-driven cases, each a small mapping plus an input tree and expected outputs, run through two drivers: Node (direct runtime) and sandbox (WP-202 session with the real prelude).

## Acceptance criteria
- [ ] AC1 The conformance suite runs every case in Node and in the sandbox, and the serialized outputs, outcomes, business references, emitted and chained documents are byte-identical between the two (section 18 minimum "SDK conformance suite identical in Node and sandbox").
- [ ] AC2 On the D96A ORDERS golden tree, `one`, `all`, `count` and `value` with each section 9 path example (`BGM`, `SG25/LIN`, `SG25/LIN[1082=10]/QTY[C186.6063=21]`, `DTM[C507.2005=137]`, `SG2[last]/NAD`) return what the edi-core path engine returns for the same tree (section 9, Q-029).
- [ ] AC3 `require` on an absent field gives the `FIELD_MISSING` outcome; `value` gives `null` (section 10).
- [ ] AC4 `add('order/lines', ...)` on an empty JSON output creates the missing parents; `set` updates the first match or creates it; `remove` returns the number removed (section 10).
- [ ] AC5 `decimal()` returns a `Decimal` whose `toString()` equals the field text for `R` and implied-decimal `N` values, and `node.set(f, new Decimal('0.1').plus('0.2'))` writes `0.3` (REQ-CON-005).
- [ ] AC6 `map` returning `void`, one `Doc` and `Doc[]`, plus `emit` with `toPartner`, `businessRef` and `filenameHint`, and `chain` with `alt`, come back in `outputs`, `emitted` and `chained` of the `ScriptResult` with those options (section 10, ports `ScriptResult`).
- [ ] AC7 `skip(reason)` and `fail(code, message)` end the run with outcomes `skip` and `fail` carrying the reason, code and message; no code after them runs (section 10).
- [ ] AC8 The section 10 example mapping with its `ctx.codes.lookup` and `ctx.fmt.date` calls removed (WP-204 adds them), compiled with WP-201 and run in the sandbox on the ORDERS golden input with a stub host, produces an `acme_order_v1` tree with the order number, buyer and lines, and the business reference set (section 10).
- [ ] AC9 Inputs cross once: the input tree is passed as one JSON value and outputs return as one JSON value per run, checked by counting bridge crossings in a test (REQ-SCR-005).
- [ ] AC10 A schemaless JSON input with `#types` and `#item` members reads and writes back unchanged when the mapping copies it (Q-122).
- [ ] AC11 The public `@spur/mapping-sdk` entry still throws `INTERNAL` when called outside the sandbox, and `etc/mapping-sdk.api.md` is unchanged (WP-007, frozen contract).
- [ ] AC12 The same mapping and input produce byte-identical output across two sessions (REQ-SCR-009).
- [ ] AC13 `packages/mapping-sdk` keeps 80% lines and branches (section 17).

## Test plan
- Conformance suite with two drivers (AC1 to AC7, AC10, AC12). Unit tests for `Fields` conversion and decimal writing.
- AC8 as an integration test in `packages/script-runtime/test/` with the real prelude and the compiler.
- Fixtures from `packages/test-fixtures/edifact/orders-default` and the sample grammars in `packages/grammar-packs/samples`.

## Out of scope
- `ctx.codes`, `ctx.counters`, `ctx.state`, `ctx.log`, `ctx.now`, `ctx.fmt` (WP-204).
- Any change to `packages/mapping-sdk/index.d.ts` or its API report: a gap in the contract means a CR and stop.
- Validating outputs against the target grammar and serializing them (the translate stage, WP-305; the test bench, WP-205).
- Usage warnings for the test bench (WP-205 part 2).

## Size
About 1,400 lines with tests. If it runs over, deliver part 1 (Doc, DocNode, Decimal, defineMapping, prelude entry, bundling, Node driver; AC2 to AC5, AC11, AC13) and stop; part 2 is the context core and the sandbox driver of the conformance suite (AC1, AC6 to AC10, AC12).

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
