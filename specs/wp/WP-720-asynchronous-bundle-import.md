# WP-720: Asynchronous bundle import
Phase: P7 · Packages: apps/api (`sources/bundles.ts`, import runner seam, new `src/import-lambda.ts`), packages/adapters-aws (async invoke helper), infra/cdk (an `import` function in the application subnets with the API's database access), apps/cli (only if `spur config push` needs a longer wait) · Depends on: WP-719, WP-607, WP-602b, WP-604b
Requirements: REQ-API-009; section 13 (`previewConfigImport`, `applyConfigImport` returns a run); section 4 (only the API and `migrate` reach Aurora); section 16 "Operations" (config promotion); Q-655 to Q-657, Q-726, Q-750; P7 backlog (`specs/backlog/P7.md`), entries of 2026-12-25: #317 review "move the bundle recompile out of the API request (asynchronous import), so large bundles never meet the gateway time limit"
Start condition: Q-750 is answered. A builder that finds this unmet reports BLOCKED and stops; the factory's status script reads only WP ids, so it may list this package as ready.

## Goal
`applyConfigImport` checks the diff hash, creates the import run and returns it at once; the recompile
and the import transaction run afterwards, as the decided Q-750 says: in an `import` function invoked
asynchronously under `aws`, and in the API process after the response locally. The run ends `ok`, or
`error` with the reason. `previewConfigImport` no longer recompiles. A bundle with the maximum number of
mappings imports without meeting the gateway time limit.

## Inputs
- The decided Q-750; `apps/api/src/sources/bundles.ts:371-373`; the run model of `applyConfigImport`; `@aws-sdk/client-lambda` in `packages/adapters-aws` (Q-726); WP-602b's API function and its database access.

## Deliverables
1. An import runner seam in the API: `inline-after-response` (local, memory) and `lambda-event` (aws).
2. `import` Lambda entry that loads the staged upload, recompiles, applies, and completes the run.
3. CDK: the function in the application subnets with RDS Proxy access, the same database credentials as the API, the payload bucket read, and an invoke grant for the API only.
4. Preview without recompile.

## Acceptance criteria
- [ ] AC1 `applyConfigImport` returns a run within 2 seconds for a bundle of 1,000 mappings on the local stack; the run later ends `ok` and the configuration matches the bundle (REQ-API-009, backlog #317).
- [ ] AC2 A bundle with a mapping that does not compile ends its run `error` naming the mapping; nothing is applied and test files are cleaned up as in WP-719.
- [ ] AC3 Applying the same upload twice with the same hash creates one import (the second call returns the first run).
- [ ] AC4 `spur config push` waits for the run and exits 0 on `ok`, 1 on `error` (WP-607 behaviour kept).
- [ ] AC5 CDK assertion: the `import` function sits in the application subnets, reaches RDS Proxy, and only the API role may invoke it (REQ-SEC-011).

## Test plan
API integration tests; handler unit tests; CDK assertions; CLI test with the local API.

## Out of scope
Asynchronous preview. Changing bundle content or diff rules.

## Size
About 700 to 1,100 changed lines with tests.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
