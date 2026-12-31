# WP-911: Documentation accuracy review, clean-room scan, G8 checklist and report
Phase: P9 · Packages: docs/guide (corrections only), docs/runbooks (g8-verification.md), specs/gates (G8 report template), tools/docs-site (clean-room scan) · Depends on: WP-901, WP-902, WP-903, WP-904, WP-905, WP-906, WP-907, WP-908, WP-909, WP-910, WP-912, WP-913, WP-914, WP-915, WP-916, WP-917, WP-918, WP-919, WP-920, WP-921, WP-922, WP-923, WP-924, WP-924b, WP-838
Requirements: section 17 Gate G8 (items 1 to 9); ADR-012; Q-1095; Q-1092; P9 backlog entry 1 ("documentation written from the spec must be checked against behaviour"); WP-838 as the pattern

## Goal
Every page of the user guide has been checked against the code and tests, not only the spec, with
contradictions fixed; a scan guards the clean-room rules for examples; a person new to Spur has timed
the first-route tutorial; and a G8 report template maps each gate item to its evidence, so the spec
owner can close G8.

## Inputs
Section 17 Gate G8; every P9 page and test; `specs/gates/G7-report.md` (from WP-838) as the pattern;
ADR-012, Q-1095, Q-1125.

## Deliverables
1. A review table in the PR description and in the G8 report template: for each guide page, the
   claims checked and the test or code path behind each; contradictions fixed in this PR, or, if the
   code is wrong, raised as a question or a follow-up entry in the P9 backlog file.
2. A clean-room scan in `tools/docs-site`, run by `pnpm verify` over `docs/guide` and
   `packages/starter-kit`, and over the test fixtures of WP-917 to WP-919: fails on an X12 `ST` segment whose transaction set id is not the invented
   sample's, on host names outside RFC 2606 and addresses outside the documentation ranges, and on words Q-1092
   forbids about release status ("production-ready", "v1.0 released"). Allowed exceptions are listed
   in one file with a reason each.
3. `docs/runbooks/g8-verification.md`: how a person new to Spur times the getting-started tutorial
   on a clean local stack (start after `pnpm stack:up` reports healthy, stop at the delivered file),
   and what to record.
4. `specs/gates/G8-report.md` as a template: one line per G8 item, the tests or runbook steps that
   prove it, and empty result fields.

## Acceptance criteria
- [ ] AC1 Every G8 item maps to named tests or runbook steps in the report template (section 17).
- [ ] AC2 Every guide page appears in the review table with at least its behavioural claims checked;
  no known contradiction is left unfixed or unrecorded.
- [ ] AC3 The clean-room scan fails on fixtures holding a non-invented `ST` id, a non-documentation
  host and a forbidden release phrase, and passes on the guide and kit (unit tests; ADR-012, Q-1095,
  Q-1092).
- [ ] AC4 The runbook states start and stop points, the stack state, and what is recorded.

## Test plan
Unit tests for the scan; documentation review.

## Out of scope
Running the timed walkthrough and signing off G8 (a person and the spec owner); new guide topics.

## Frozen contracts
None.

## Size
About 500 to 900 changed lines.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
