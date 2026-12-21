# WP-112: Golden and property suites across codecs
Phase: P1 · Packages: packages/test-fixtures, packages/edi-core (tests only), .github/workflows · Depends on: WP-104, WP-105, WP-106, WP-107, WP-108, WP-109, WP-110
Requirements: REQ-GRM-004, REQ-GRM-006, REQ-GRM-010, REQ-GRM-014; section 17 Property and Golden layers and Gate G1

## Goal
The evidence for Gate G1 exists: a golden suite across the six v1 editypes that have grammars (`edifact`, `x12`, `xml`, `json`, `csv`, `fixed`), run through the full parse pipeline (codec, structure, field validation), and fast-check property suites that generate trees from grammars, serialize, parse and compare, at 1,000 cases per grammar on every PR and 100,000 cases nightly. Cross-codec conformance tests prove that every registered codec honours the `EditypeCodec` contract the same way.

## Inputs
- Section 17 (Property: "Generate trees from grammars, serialize, parse, compare", 1,000 cases per grammar in CI, 100,000 nightly; Golden: changes only via `pnpm golden:update`; G1 conditions).
- WP-104 to WP-109 codecs and their golden cases; WP-110 validator; WP-101 golden harness; WP-102 façade and registry.
- Sample grammars in `packages/grammar-packs/samples` (WP-006).
- Q-030 (decided): no `raw` codec in P1; the golden suite covers the six editypes that have grammars, and passthrough of `raw` files belongs to the P3 parse stage. Q-035 (decided): the property suite covers the sample grammars plus schemaless JSON, and this package depends on WP-110.

## Deliverables
- `packages/test-fixtures/src/arbitraries/`: a fast-check arbitrary `treeFromGrammar(compiledGrammar)` that generates valid trees respecting structure `min`/`max` (with a cap on repeats), field types, lengths, decimals, code lists from an injected fixture, and the grammar's charset and separators (values that need escaping included).
- Property suites in `packages/edi-core/test/property/`: for each sample grammar (and the editype-specific schemaless JSON mode), serialize then parse gives a semantically equal tree and no error issues (REQ-GRM-006); serialize, parse, serialize gives byte-equal output (canonical form, REQ-GRM-006); generated invalid mutations (a too-long field, a missing mandatory record) produce issues with every REQ-GRM-004 field.
- Case count from `SPUR_PROPERTY_RUNS` (default 1,000); seeds printed on failure so a failing case can be replayed.
- `.github/workflows/nightly.yml`: a scheduled job running the property suites with `SPUR_PROPERTY_RUNS=100000`.
- Golden suite additions so that each editype with a codec has at least twelve cases through the full pipeline (codec, structure, WP-110 validation), at least three of them invalid with an expected issues file.
- Conformance tests: every codec in the registry declares its editype, rejects input of another editype with a `PARSE_SYNTAX` issue rather than a throw, returns byte ranges that slice the input exactly for each document, and never throws a non-`SpurError` on fuzzed bytes (fast-check byte arrays).

## Acceptance criteria
- [ ] AC1 Golden suite green for `edifact`, `x12`, `xml`, `json`, `csv` and `fixed`, each with at least twelve cases including at least three invalid cases with expected issues (section 17 G1 "Golden suite green for all v1 editypes"; per Q-030 the suite covers the six editypes with grammars, and `raw` passthrough belongs to P3).
- [ ] AC2 Property round trip passes with 1,000 generated trees per sample grammar in the PR test run (section 17 Property, REQ-GRM-006).
- [ ] AC3 The nightly workflow runs the same suites with 100,000 cases per grammar and fails the job on any failure (section 17 Property, G1 "property tests green nightly").
- [ ] AC4 A failing property prints its seed, and rerunning with that seed reproduces the failure (tested with a deliberately broken codec stub).
- [ ] AC5 Fuzzed byte input to every codec produces issues or a parsed tree, never an uncaught non-`SpurError` exception (REQ-CON-004, REQ-GRM-014).
- [ ] AC6 Every issue produced in the golden and property suites carries the REQ-GRM-004 fields required by WP-110's rules (REQ-GRM-004).
- [ ] AC7 `pnpm golden:update` is the only path that rewrites golden files; the PR explains each golden change (section 17 Golden).

## Test plan
- This work package is tests. Keep the PR-time runtime of the property suites under five minutes on the CI runner; if 1,000 cases per grammar exceed that, report it in the PR rather than lowering the count.

## Out of scope
- Fixing codec bugs found here beyond small fixes; larger defects become follow-up bug-fix PRs, each starting with a failing test (AGENTS.md).
- A `raw` codec or `raw` golden cases: passthrough of `raw` files belongs to the P3 parse stage (Q-030).
- Benchmarks and the envelope scan (WP-113). Property tests over the full D96A pack (Q-035).

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
