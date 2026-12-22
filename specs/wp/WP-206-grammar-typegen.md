# WP-206: Grammar-generated TypeScript types
Phase: P2 · Packages: packages/grammar (src/typegen), packages/grammar-packs (tests over the D96A pack only) · Depends on: WP-102, WP-007, WP-111
Requirements: REQ-GRM-013, REQ-GRM-018, REQ-GRM-015, REQ-GRM-016, REQ-GRM-017, REQ-CON-002; section 10 "Typed paths"; Q-014

## Goal
A pure generator turns a resolved grammar into TypeScript declarations that augment the frozen `MessageTypes` registry of `@spur/mapping-sdk` (Q-014), so that in a mapping a wrong path or field for that message type fails type-checking (REQ-GRM-013), while every valid path, including filtered, indexed and relative paths such as the section 10 example uses, type-checks. The declarations carry the grammar documentation as JSDoc (REQ-GRM-018). Because TypeScript does not show JSDoc for string-literal arguments under the frozen registry shape (Q-230), the generator also exports a documentation lookup by path and field that editors use for hover and completion. The generator has no I/O and runs in the browser, so the mapping studio (WP-511) can call it on grammar bodies from `grammar(id)`.

## Inputs
- Section 10 "Typed paths" and `packages/mapping-sdk/index.d.ts` (frozen): `MessageTypes`, `PathOf<M>` (from `paths`, a string union), `FieldOf<M>` (from `fields`, a string union). `Doc<M>` and `DocNode<M>` use the same `PathOf<M>` for absolute and relative paths. Read only.
- Section 9 (paths, field addresses, documentation properties), REQ-GRM-013, 015 to 018.
- WP-102: `resolveGrammar`, `grammarSource`, `ResolvedGrammar` with `DocProvenance` (the layer each documentation key came from). WP-111: the D96A pack in `packages/grammar-packs/edifact/D96A`.
- WP-007 test `packages/mapping-sdk/test/typed-paths/augmented.ts`: the hand-written stand-in this generator replaces; it lists relative paths (`QTY`) in `paths`.
- WP-511 relies on: a pure generator runnable in the browser on grammar bodies, with JSDoc. Decided (2026-12-22): Q-230. Hover and completion text comes from the exported lookup, which WP-511's Monaco providers use; the WP-206 minimum "hover shows grammar documentation" is met through it.

## Deliverables
- `packages/grammar/src/typegen/` (no I/O, no Node built-ins; REQ-CON-002), exported from `@spur/grammar`:
  - `generateMessageTypes(grammars: ResolvedGrammar[], options?)` returning declaration text: one `declare module '@spur/mapping-sdk' { interface MessageTypes { ... } }` block with one entry per message type, keyed by `messageType`.
  - `paths`: every absolute path from the root (records and group names as steps), and every relative path from any group or record instance (the suffixes), because `DocNode<M>` uses the same union. Each step accepts optional filters (`[field=literal]`, `[field!=literal]`) and an index (`[n]`, `[last]`), expressed with template literal types, so `SG25/LIN[1082=10]/QTY[C186.6063=21]`, `DTM[C507.2005=137]` and `SG2[last]/NAD` type-check while an unknown step does not.
  - `fields`: every field address of the message: simple (`1004`), composite (`C002.1001`) and repeated (`C516[1].5025`) forms.
  - JSDoc: the generator emits a documentation interface per message type, with one documented member per path and field (title, usage, description, example, notes, code meanings, deprecated), and derives the `paths` and `fields` unions from its keys, so the documentation lives in the declarations (REQ-GRM-018). Documentation from overlays names its layer (REQ-GRM-017).
  - `pathDocs(grammar, path)` and `fieldDocs(grammar, path, field)`: the same documentation as data (`{ title, usage, description, example, notes, codes: [{ code, meaning }], layer }`), for editor hover and completion providers (Q-230), and `listCompletions(grammar, prefixPath)` returning the next steps with their documentation.
  - Size guard: when one message's unions would exceed a documented member count that keeps `tsc` under its union limits, the generator falls back for that message type in a documented, still-type-safe way (for example dropping relative suffix paths deeper than a set level) and says so in a header comment.
- Deterministic output: the same grammar gives byte-identical text (stable ordering).

## Acceptance criteria
- [ ] AC1 With types generated from the sample grammars `edifact/ORDERS_D96A` and `json/acme_order_v1`, the section 10 example mapping type-checks with `strict` and no errors (REQ-GRM-013).
- [ ] AC2 In the same setup, a wrong path (`inn.one('XYZ')`), a wrong step in a filtered path (`SG25/LIX[1082=10]`), a wrong field (`inn.value('BGM', '9999')`, `node.get('9999')`) and an output path not in the `to` grammar each fail type-checking, written as `@ts-expect-error` lines that `tsc` must accept (section 18 minimum "Wrong path or field in a mapping fails type-check").
- [ ] AC3 Relative paths from a `DocNode` (`lin.one('QTY[C186.6063=21]')`) and repeated field addresses (`C516[1].5025` where the grammar repeats C516) type-check (section 9, section 10).
- [ ] AC4 A message type that is not generated keeps plain `string` paths and fields (section 10, Q-014).
- [ ] AC5 The generated declarations contain, for a documented record and field, a JSDoc block with title, usage, description, example and code meanings; for a note added by an overlay, the JSDoc names the layer (REQ-GRM-015 to 018).
- [ ] AC6 `pathDocs` and `fieldDocs` return the same documentation as data, with the layer; `listCompletions(grammar, 'SG25/')` lists `LIN` and the other children of SG25 with their titles (REQ-GRM-018, Q-230).
- [ ] AC7 Types generated for every message in the D96A pack type-check together with the SDK in one program, with no TS2590 ("union type that is too complex") or other error, within a time bound recorded in the test (REQ-GRM-013, section 18 minimum).
- [ ] AC8 The generator imports nothing with I/O: the Biome boundary rule passes, and a test bundles `@spur/grammar`'s typegen entry for the browser platform with esbuild (a dev dependency here; add it to the catalog if WP-201 has not yet) without Node built-ins (REQ-CON-002, WP-511).
- [ ] AC9 Output is deterministic: generating twice gives byte-identical text.
- [ ] AC10 `packages/grammar` keeps 90% lines and branches (section 17).

## Test plan
- Type-level tests in `packages/grammar/test/typegen/`: generate declarations into a temp folder, then compile fixture mappings with the TypeScript compiler API against `@spur/mapping-sdk` and the generated file (AC1 to AC4), in the style of `packages/mapping-sdk/test/compile.test.ts`.
- Unit tests for JSDoc content and the lookup functions (AC5, AC6, AC9).
- AC7 in `packages/grammar-packs/test/` (which already depends on `@spur/grammar`), so `packages/grammar` takes no dependency on the pack.
- Test names carry ids, for example `REQ-GRM-013 wrong field fails type-check`.

## Out of scope
- Monaco integration, hover and completion providers in the console (WP-511 uses the lookup functions).
- Reference pages per message type (REQ-GRM-019).
- Any change to `packages/mapping-sdk/index.d.ts` (frozen). If the frozen registry shape blocks an acceptance criterion, raise a CR and stop that criterion.
- Narrowing relative paths to the node's own position: the frozen `DocNode<M>` uses one union for the whole message, so a valid path of the message is accepted at any node.

## Size
About 1,000 lines with tests. One session.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
