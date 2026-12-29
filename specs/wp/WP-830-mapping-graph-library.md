# WP-830: Visual mapper 1: the mapping graph library (parser, printer, property tests)
Phase: P8 · Packages: packages/mapping-graph (new; used by apps/web only, no I/O) · Depends on: WP-710, WP-207, WP-206, WP-527
Requirements: REQ-WEB-015; section 14 "Mapping studio behaviour"; docs/spikes/visual-mapping.md; P8 backlog entry 7; REQ-SCR-001, REQ-SCR-009, REQ-CON-002; section 17 property layer; Q-970; P7 backlog entry of 2026-12-28 (#399 review: the two parenthesis gaps and the generate-and-compare property test)

## Goal
`packages/mapping-graph` turns a mapping script into the ordered graph of the spike (steps over
expressions, unknown code kept verbatim) and prints a graph back into a script, hardened from
`tools/visual-mapping-spike`. The two parenthesis gaps that change behaviour are fixed, and a
generate-and-compare property test shows that parsing and printing never changes what a script does.

## Inputs
`tools/visual-mapping-spike/src/parse.ts`, `emit.ts`, `model.ts` and its tests; the spike report
(findings 1 to 5, construct coverage table); the WP-207 sample mappings in
`packages/test-fixtures/mappings/samples/` (Q-953); `compileMapping` and `runMappingTests`.

## Deliverables
1. The package: `parseMapping(source) -> MappingGraph | ParseFailure`, `printMapping(graph) -> string`,
   the graph types, and per-step source spans (used by WP-831).
2. Precedence fixes: `(new Date).toISOString()` and `(a?.b!).c()` keep their parentheses; the
   precedence table reviewed for every operator the graph models, with a test per row.
3. Property tests (fast-check): generated mapping scripts from a grammar of the constructs the graph
   models plus random code nodes (including `a?.[0].f()`, labelled loops, destructuring, comments)
   are parsed and printed, then both versions are compiled and run in the sandbox on generated inputs;
   outputs and errors must be equal; and print-parse-print is a fixed point.
4. TypeScript loading per Q-970 (the package imports `typescript` so that `apps/web` can put it in a
   lazily loaded worker chunk).

## Acceptance criteria
- [ ] AC1 For each WP-207 sample, the printed script compiles and passes every case of its folder, and
  print-parse-print is a fixed point (spike finding 1).
- [ ] AC2 `(new Date).toISOString()` and `(a?.b!).c()` round-trip with unchanged behaviour (P7 backlog
  entry of 2026-12-28).
- [ ] AC3 The generate-and-compare property runs 1,000 cases in CI (in a dedicated CI job without
  coverage; spec owner, review round 1 of #410) and is wired for 100,000 nightly, with
  no behaviour difference; a seeded failing case found during development stays as a regression test.
- [ ] AC4 Any construct outside the graph becomes a code node holding its exact source text (test per
  "code-only" row of the coverage table).
- [ ] AC5 Statement order is kept: `setBusinessRef`, counter calls and state reads after writes keep
  their positions (spike finding 5).
- [ ] AC6 The package imports nothing with I/O and nothing from `apps/` (lint boundary, REQ-CON-002).
- [ ] AC7 `tools/visual-mapping-spike` is left unchanged.

## Test plan
Unit tests from the spike's round-trip and regression tests, extended; the property test; sandbox
comparison through `@spur/script-runtime` in tests only.

## Out of scope
Preserving untouched text and comments (WP-831); any UI.

## Frozen contracts
None (the script stays the stored form).

## New dependencies
`typescript` becomes a runtime dependency of this package (Apache-2.0, already in the lockfile), per
Q-970.

## Size
About 1,200 to 1,500 changed lines.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
