# WP-907: Mapping cookbook with tested recipes
Phase: P9 · Packages: docs/guide/mappings (cookbook pages and recipe folders), tools/docs-site (test that compiles every recipe and runs its test cases) · Depends on: WP-901, WP-205, WP-206, WP-511, WP-527, WP-528, WP-318, WP-319, WP-835, WP-836
Requirements: REQ-SCR-001, REQ-SCR-003 to REQ-SCR-012, REQ-GRM-013, REQ-GRM-015 to REQ-GRM-018, REQ-PRT-002, REQ-PRT-003, REQ-CL-001 to REQ-CL-003, REQ-CNT-001, REQ-ST-001, REQ-WEB-015; section 10; P9 backlog entry 1 ("a mapping cookbook")

## Goal
A developer who knows TypeScript finds a worked, tested recipe for each common mapping task. Each
recipe is a real mapping with real test cases in the repository; the page shows its code, and CI
compiles it and runs its cases, so the cookbook cannot drift from the SDK. A section explains the
visual view and what stays code.

## Inputs
Section 10 and the public mapping SDK (`packages/mapping-sdk/index.d.ts`, frozen, read only); the test
bench library and `spur mapping test` (WP-205); the invented sample grammars; the section 10 example
fixtures (WP-527); hooks and `@lib` modules (WP-318, WP-319); the visual view (WP-835, WP-836).

## Deliverables
1. `docs/guide/mappings/index.md`: how a mapping runs (input tree, output trees, `ctx`), limits
   (REQ-SCR-003), determinism and side effects (REQ-SCR-006, REQ-SCR-009), errors that point to the
   source line (REQ-SCR-008), versions, test cases and publishing (REQ-SCR-010, REQ-SCR-011), grammar
   hints and types in the editor (REQ-GRM-013, REQ-GRM-015 to REQ-GRM-018).
2. About ten recipes, each a folder `docs/guide/mappings/recipes/<name>/` with the mapping, its input
   samples, test cases and expected outputs, and a page that includes the code: header and line loops;
   required fields and defaults; dates, times and decimals with `Decimal`; code list lookups
   (REQ-CL-001 to REQ-CL-003); numbers from counters (REQ-CNT-001, REQ-SCR-007); remembering values in
   the state store (REQ-ST-001); one input to several outputs and choosing the receiving partner
   (REQ-PRT-002, REQ-PRT-003); skipping and failing with a tenant code; chaining; shared `@lib`
   modules and hook scripts (REQ-SCR-012).
3. `docs/guide/mappings/visual.md`: the Code and Visual tabs over one draft, what the canvas shows,
   which constructs stay read-only code nodes, keyboard use, and that the script remains the only
   stored form (REQ-WEB-015).
4. A test in `tools/docs-site` that compiles every recipe against the public SDK types and runs its
   test cases with the test bench library; and a test that the code shown on each page equals the
   recipe file.

## Acceptance criteria
- [ ] AC1 Every recipe compiles against `packages/mapping-sdk/index.d.ts` and all its test cases pass
  in `pnpm verify` (REQ-SCR-001, REQ-SCR-011).
- [ ] AC2 The code on each page is the recipe file, unchanged (test); editing one without the other
  fails.
- [ ] AC3 Each recipe in deliverable 2 exists with at least one passing and one edge test case (for
  example a missing optional field or an unknown code).
- [ ] AC4 Recipes use only the invented sample grammars or grammars written for the recipe with
  invented names; no X12 transaction set and no UNECE text (ADR-012, Q-1095).
- [ ] AC5 The limits and behaviour the index page states match section 10 and the runtime constants;
  the reviewer cites the tests.
- [ ] AC6 `pnpm docs:build` passes its link check.

## Test plan
Vitest in `tools/docs-site` driving the WP-205 test bench library; docs link check.

## Out of scope
Changes to the SDK, the runtime or the studio; grammar authoring guides (Q-1124).

## Frozen contracts
`packages/mapping-sdk/index.d.ts` is read only. If a recipe needs an SDK change, raise a CR and drop
the recipe.

## Size
About 1,100 to 1,500 changed lines, recipes and fixtures included.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
