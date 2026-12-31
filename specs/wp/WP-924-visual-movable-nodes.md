# WP-924: Visual mapper drag and drop 4: movable nodes, part 1 (the layout block in the script)
Phase: P9 · Packages: packages/mapping-graph (layout block: parse, print, node keys, size cap; property tests) · Depends on: WP-921, WP-923
Requirements: REQ-WEB-025 (new), REQ-WEB-015, REQ-SCR-001, REQ-SEC-007 (source size limit); section 14 "Mapping studio behaviour"; section 17 property layer; Q-1170 (decided 2026-12-31: a comment block in the script); spec owner's decision of 2026-12-31 (drag and drop in the visual mapper)

## Goal
Node positions live in the mapping script, so they are shared, versioned and published with it
(Q-1170). The script stays the only stored form (REQ-WEB-015): the positions are one structured
comment block at a fixed place after the default export, which the runtime never sees. This package
gives `packages/mapping-graph` the block: it parses it into the graph, prints it back byte-identical
when no node moved, rewrites only the block when positions change, gives every node a key that stays
stable across edits that do not touch it, caps the block's size, and reports a malformed or
hand-edited block as a warning without ever failing the parse. WP-924b builds the canvas on it.

## Inputs
- `packages/mapping-graph/src/model.ts` (`MappingGraph`, `MappingLayout`, `hashSource`),
  `parse.ts` (the default export must be the last statement; text after it), `print.ts` (with
  `original`, the text after `layout.body.close` is copied; without it, nothing after the export is
  printed today).
- `apps/web/src/lib/mappings/canvas.ts` (`CanvasNode` kinds, labels and addresses): what a node key
  must identify.
- `packages/script-runtime/src/compile.ts` (esbuild with `legalComments: 'none'`: comments are
  dropped from the compiled bundle; the source map keeps the source text), `abi.ts`
  (`MAX_SOURCE_BYTES`, 1 MiB, REQ-SEC-007).
- Q-1170.

## Deliverables
1. The block format, in one module with its Zod schema:
   `/* spur-layout v1 {"nodes":{"<key>":[x,y],…},"sum":"<checksum>"} */`, alone at the end of the
   file after the default export, on its own lines. Keys are hashes and positions are integers, so
   the block never holds script text, paths or values, and never contains `*/`. `sum` is a checksum
   of the `nodes` text, so a hand edit is detected.
2. Node keys: `nodeKey` hashes a node's kind, its identity in the graph (its read or target address,
   variable or loop item name, function kind and settings, or a code node's statement hash) and its
   occurrence among nodes with the same identity. It never uses step indexes or source offsets, so a
   key survives edits elsewhere and step moves. The canvas (WP-924b) uses it.
3. Parse: `parseMapping` returns the positions as `graph.positions` (a map from key to point) and the
   block's span in the layout, plus `graph.layoutWarning` when a block is there but cannot be used:
   not valid JSON or schema, an unknown version, a wrong checksum, over the cap, more than one block,
   or a marked block anywhere but the fixed place. A block that cannot be used yields no positions,
   and is never an error: the graph, the Visual tab and compilation work as without it. A marked block
   elsewhere is left as ordinary comment text.
4. Print: with `original`, an unchanged `positions` copies the block's bytes exactly; changed
   positions rewrite only the block's text (adding it at the fixed place when absent, removing it when
   positions are empty). Without `original`, the block is printed from `positions`, so it is never
   lost when the library style prints the whole script. Positions whose key no node has are dropped
   whenever the block is rewritten; edits that do not change positions never rewrite it.
5. `LAYOUT_BLOCK_MAX_BYTES` (64 KiB), a named constant: a rewrite that would exceed it drops the
   positions of the nodes furthest down the step order and reports that it did; a parsed block over
   the cap is ignored with a warning. The cap keeps any script far below `MAX_SOURCE_BYTES`.
6. Operations `setPositions(graph, changes)` and `resetPositions(graph)`, pure like the other edits.

## Acceptance criteria
- [ ] AC1 For every WP-207 sample and every property-generated script, with and without a block,
  parse then print with `original` returns the exact input bytes (REQ-WEB-015).
- [ ] AC2 `setPositions` changes only the block's lines in a line diff; `resetPositions` removes the
  block and nothing else (unit tests and a property over random position changes).
- [ ] AC3 Property (fast-check, in the WP-830 generate-and-compare job): for generated scripts with
  random blocks, valid, malformed and hand-edited, the script compiles exactly when the script without
  the block compiles, and runs in the sandbox on generated inputs give equal outputs and errors; the
  compiled bundle holds no part of the block. 1,000 cases in CI, wired for 100,000 nightly.
- [ ] AC4 A malformed block, a wrong checksum, an unknown version, two blocks, a block over
  `LAYOUT_BLOCK_MAX_BYTES` and a marked block before the export each give a `layoutWarning`, no
  positions, and the same graph steps as the script without it (one unit test each).
- [ ] AC5 Node keys stay the same across WP-921 moves, WP-922 drops and WP-923 insertions into other
  steps, and differ for two nodes of the same kind with different identities (property and unit
  tests); positions of removed nodes are dropped on the next rewrite.
- [ ] AC6 Printing without `original` keeps the block; print-parse-print is a fixed point with a
  block (extends WP-830 AC1).
- [ ] AC7 The library still imports nothing with I/O and nothing from `apps/` (lint boundary).

## Test plan
Unit tests for the format, schema, checksum, keys, cap and each warning; round-trip and property
tests extended with blocks; sandbox comparison through `@spur/script-runtime` in tests only.

## Out of scope
The canvas, dragging, the warning's display and Reset in the studio (WP-924b); any change to the
script runtime, the compiler, the API or the database.

## Frozen contracts
None. The block is a comment in the script, the only stored form; `packages/db/schema` and
`apps/api/schema.graphql` are unchanged.

## New dependencies
None.

## Size
About 900 to 1,300 changed lines.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
