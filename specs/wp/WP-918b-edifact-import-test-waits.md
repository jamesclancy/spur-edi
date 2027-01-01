# WP-918b: Wait for async steps in the EDIFACT import tests
Phase: P9 · Packages: apps/web (test/grammar-new-edifact.test.tsx) · Depends on: WP-918
Requirements: REQ-WEB-011 (tests only)

## Goal
The WP-918 component tests no longer fail when the directory reader's result arrives late. On main,
run 53066364805 failed once in verify (tests) with "Unable to find an accessible element with the
role "group" and name "Message type"" under coverage load, and passed on re-run. Every element that
appears after async work is awaited.

## Inputs
WP-918's component tests (`apps/web/test/grammar-new-edifact.test.tsx`) and library tests
(`apps/web/test/grammar-edifact-import-lib.test.ts`).

## Deliverables
1. Every element that appears after the reader, a build or a mock API call is found with `findBy`
   and an explicit timeout, never with `getBy`. No sleeps.
2. A test in which the fake reader is held until the test releases it: the dialog shows it is
   reading, and the message picker appears once the read returns.

## Acceptance criteria
- [ ] AC1 With the fake reader slowed by 1.5 seconds (a local probe, not committed), every WP-918
  component test passes. Without the fix, the same probe fails them.
- [ ] AC2 The two WP-918 test files pass 20 times in a row with `SPUR_COVERAGE=1`.
- [ ] AC3 The slow-read test (WP-918b) passes.

## Test plan
Component tests only.

## Out of scope
Any change to the dialog or the reader.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
