# WP-527: Section 10 example fixtures follow the sample grammar (Q-233)
Phase: P2 · Packages: packages/script-runtime (test fixtures only), packages/grammar (typegen tests only) · Depends on: WP-201, WP-206
Requirements: section 10 example (as amended 2026-12-22), WP-201 AC1, WP-206 AC1, REQ-GRM-013; Q-233 (decided)

## Goal
The tests that copy the section 10 example match the amended example. The example now writes the sample `json/acme_order_v1` grammar's `header` and `lines/line`, so WP-206 AC1 is met against the real sample grammars, and the `SPEC-Q-233` workaround goes.

## Inputs
- Q-233 and its decision; section 10's example as amended.
- `packages/script-runtime/test/fixtures/mappings/orders-to-json.ts` and any other copy of the example.
- `packages/grammar/test/typegen/`: the `SPEC-Q-233` test grammar and the rewritten-output copy of the example.

## Deliverables
- Every fixture that copies the section 10 example matches it exactly.
- The WP-206 type test compiles the amended example against types generated from the two sample grammars, `edifact/ORDERS_D96A` and `json/acme_order_v1`.
- The `SPEC-Q-233` test grammar, the rewritten copy and their markers are removed. Keep a type test showing that a wrong output path, such as `order`, fails.

## Acceptance criteria
- [ ] AC1 The amended section 10 example, copied exactly, compiles with `compileMapping` and type-checks with `strict` against the sample grammars (WP-201 AC1, WP-206 AC1).
- [ ] AC2 The output path `order` fails to type-check against `json/acme_order_v1` (REQ-GRM-013).
- [ ] AC3 No `SPEC-Q-233` marker remains.

## Out of scope
- Product code, the sample grammar and its golden files.

## Size
About 50 to 150 changed lines.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
