# WP-101: Tree model and path engine
Phase: P1 · Packages: packages/edi-core, packages/test-fixtures · Depends on: WP-001, WP-004
Requirements: section 9 "Tree model" and "Paths"; REQ-GRM-004 (node path format), REQ-CON-001, REQ-CON-002, REQ-CON-003, REQ-CON-004, REQ-CON-010 (`pnpm golden:update`); section 10 `Doc` and `DocNode` semantics (tree-level operations only); section 17 Golden layer

## Goal
`packages/edi-core` exists with the in-memory tree every codec produces and every mapping reads and writes, and a path engine that parses the path grammar of section 9 and selects, creates and removes nodes. `packages/test-fixtures` exists with the golden-file layout and harness that every codec work package uses, and `pnpm golden:update` is the only way to rewrite golden files. No grammar, codec or I/O is involved yet.

## Inputs
- Section 9 "Tree model" (`FieldValue`, `Node { rec, f, c? }`, field addresses `1004`, `C002.1001`, `C516[1].5025`) and "Paths" (the path grammar and its five examples).
- Section 10 SDK contract in `packages/mapping-sdk/index.d.ts` (frozen): `one`, `all`, `count`, `value`, `add` ("creates missing parent groups"), `set` ("updates the first match or creates it"), `remove`. This package supplies the tree-level operations; the SDK wrapper is WP-203.
- WP-004 `SpurError` and error codes; WP-001 workspace, Biome boundary rule (REQ-CON-002) and `vitest.shared.ts` (90% threshold for edi-core, section 17).
- Q-029 (decided): tree shape and path semantics the spec leaves open. Builders follow its decision, which confirms the conservative reading.

## Deliverables
- `packages/edi-core/package.json` (`@spur/edi-core`, MIT, ESM), `tsconfig`, `vitest.config.ts` with `coverageThreshold: 90`.
- `src/tree/`: the `Node` and `FieldValue` types exactly as section 9 gives them; a Zod schema and `parseTree(json)` that validates a tree arriving from outside (for example a sandbox output, REQ-CON-003); deep clone and structural equality helpers.
- `src/path/`: a hand-written path parser (`parsePath(text)` to an AST of steps, filters and index, and `parseFieldAddress(text)` for simple, composite and repeated addresses), `select(root | node, path)` for absolute and relative paths, `count`, `getField(node, address)` and `setField(node, address, value)`, `addPath(root, path, fields?)` creating missing parent group nodes, `setPath` (first match or create), `removePath` returning the number of removed nodes, and `nodePath(root, node)` rendering the REQ-GRM-004 form `SG25[3]/QTY[1]`. Parsed paths are cached in a bounded map.
- Invalid paths and field addresses throw `SpurError` with the code in Q-029's decision (`MAPPING_ERROR`), and a safe message that names the column of the error.
- `packages/test-fixtures/`: package scaffold, the folder layout `<editype>/<case>/` (input, expected tree JSON, expected output, optional expected issues JSON), and a golden harness (`runGoldenCases(editype, fn)`) that compares results with the stored files and rewrites them only when `SPUR_GOLDEN_UPDATE=1`.
- Root script `pnpm golden:update` that runs the golden tests with `SPUR_GOLDEN_UPDATE=1` (REQ-CON-010).

## Acceptance criteria
- [ ] AC1 `parsePath` accepts every example in section 9 (`BGM`, `SG25/LIN`, `SG25/LIN[1082=10]/QTY[C186.6063=21]`, `DTM[C507.2005=137]`, `SG2[last]/NAD`) and returns the expected AST (section 9 "Paths").
- [ ] AC2 Malformed paths (empty step, trailing `/`, unclosed `[`, missing literal, unknown operator, non-integer or zero index, index before a filter, invalid field address) are rejected with `SpurError` `MAPPING_ERROR` and the error column (section 9 grammar, REQ-CON-004, Q-029).
- [ ] AC3 The path parser and field-address parser modules have 100% branch coverage, enforced by a per-file coverage threshold in `vitest.config.ts` (section 18 minimum).
- [ ] AC4 `select` honours filters (`=`, `!=`), index (`[n]`, `[last]`) and relative paths from a node, on a hand-built ORDERS-shaped tree, with the semantics of Q-029's decision: group instances are nodes with `rec` = group name and `f` = `{}`; the root's `rec` is the message type; `[n]` is 1-based and applies after the step's filters (`LIN[1082=10][2]` is the second LIN with 1082 = 10); a filter on an absent field never matches, for `=` or `!=`.
- [ ] AC5 Field addresses `1004`, `C002.1001` and `C516[1].5025` read and write the values the section 9 tree model describes.
- [ ] AC6 `addPath('SG25/LIN')` on a tree without `SG25` creates the group node and the record; `setPath` updates the first match when one exists and creates it otherwise; `removePath` returns the count removed (section 10 `add`, `set`, `remove`).
- [ ] AC7 `nodePath` renders `SG25[3]/QTY[1]` for the first QTY of the third SG25 instance (REQ-GRM-004).
- [ ] AC8 `parseTree` rejects trees with a missing `rec`, a non-object `f`, or field values outside `FieldValue` (REQ-CON-003).
- [ ] AC9 The golden harness fails a test when an output differs from its stored file, and `pnpm golden:update` rewrites the file so the next run passes (section 17 Golden, REQ-CON-010).
- [ ] AC10 `packages/edi-core` imports no I/O module (Biome boundary rule passes, REQ-CON-002) and meets 90% lines and branches (section 17).

## Test plan
- Table-driven unit tests for the parser (valid and invalid cases), `select`, field addresses, mutations and `nodePath`; fast-check property: `parsePath(print(ast))` equals `ast` for generated ASTs.
- A sample golden case under `packages/test-fixtures/tree/` exercising the harness in both modes.
- Test names carry ids, for example `section-9 paths parses SG25/LIN[1082=10]/QTY[C186.6063=21]`.

## Out of scope
- Grammars, structure matching and codecs (WP-102 onward). Charset and decimal handling (WP-103).
- The SDK `Doc` and `DocNode` wrappers and typed accessors such as `decimal()` (WP-203).
- Path completion or typed paths (WP-206).

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
