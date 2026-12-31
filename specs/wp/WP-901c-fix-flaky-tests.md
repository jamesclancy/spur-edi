# WP-901c: Fix the reference generator timeout and the mapping audit id flakes
Phase: P9 · Packages: tools/docs-site, packages/graphql · Depends on: WP-901
Requirements: the spec owner's request of 2026-12-31 to fix two tests on main that fail CI at random
now, rather than in the backlog; WP-903 AC6 deliverable 3; WP-719 AC4 (REQ-API-008)

## Goal
Two tests stop failing CI at random, and each still catches the fault it was written for.
`tools/docs-site/test/reference.test.ts` › "WP-903 AC6 deliverable 3 two generator runs give
identical files, with types sorted" runs in about 1.3 s locally but 2.7 to 13 s on CI, and hit its
20 s timeout five times on 2026-12-31. `packages/graphql/test/mapping-audit.test.ts` › "WP-719 AC4
REQ-API-008 the mock saveMappingDraft and publishMapping audits hold no source" asserts that the
audit JSON does not contain `caf`, which a random UUIDv7 in that JSON can contain (about 1 run in 100).

## Inputs
WP-903 (generated reference, staleness and determinism tests); WP-719 AC4 and Q-749 (audit images
carry the source digest and length, never the text); `newId` in `@spur/domain` (UUIDv7).

## Deliverables
1. graphql: a test that forces every new id to contain `caf` and fails on the old assertion. The
   audit check then looks for a sentinel in the mapping source (`SOURCE_SENTINEL_7f3e`), `café` and
   `export default`, none of which can occur in an id, a timestamp or a hex digest.
2. docs-site: the determinism test compares one CLI run in its own process with one in-process run
   over freshly loaded inputs, instead of two CLI runs, halving its cost; no timeout change.
3. No product code changes.

## Acceptance criteria
- [ ] AC1 With every new id containing `caf`, the mapping audit test passes; the old assertion fails.
- [ ] AC2 The mapping audit tests fail when the audit image includes the source text under any key.
- [ ] AC3 The determinism test fails when the generator orders channel types at random.
- [ ] AC4 The determinism test takes about half its former time under coverage, measured locally.

## Test plan
Run both test files with and without coverage; probe AC2 and AC3 by changing product code
temporarily and restoring it.

## Out of scope
Other slow or flaky tests; product code; raising the shared 20 s test timeout.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
