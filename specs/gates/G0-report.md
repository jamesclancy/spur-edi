# Gate G0 report: foundations and contracts

Prepared by: Integrator station · Date: 2026-12-21 · Commit: `b7d8d20` (origin/main)
Spec refs: section 17 "Phase gates" and "Test layers", section 18 P0 (WP-001 to WP-012)

The gatekeeper decides. You approve Gate G0 by merging this PR.

## Recommendation: GO

Every automated check is green, and the local stack boots in under 2 minutes. The first version of this report recommended NO-GO only because approval steps were outstanding. The gatekeeper took them on 2026-12-21, and they are recorded in this PR:

1. **ADRs accepted.** ADR-003, 005, 006, 008, 009, 010 and 011 now read `Status: Accepted (Gate G0, 2026-12-21)`, and the index in `specs/adr/README.md` matches. ADR-001, 004, 007 and 012 stay `Proposed` until G1, G2 or G6, and ADR-002 until the first external release.
2. **Contract questions answered.** None needs a code change before the freeze:
   - Q-018: all four grammar schema readings confirmed. WP-006 AC4 and section 9 now say the section 9 example is valid against `grammar.v1.json`.
   - Q-023: `processing -> discarded` for `ctx.skip()` added to the section 8 table. The P3 work package that adds `ctx.skip()` implements it in `packages/domain` and `packages/tracking`.
   - Q-025: `#` will be allowed in the three whole-sort-key inputs through a change request approved before WP-302. `keys.ts` freezes strict, which can be relaxed later without breaking callers.
   - Q-027: `test_indicator` stores `'T'`, `'P'` or null (section 7). WP-502 validates it and rejects unresolvable rules on write. The compiler keeps failing the compile as a backstop.

Merging this PR approves Gate G0 and these decisions.

## Pass conditions (section 17, G0)

| Condition | Status | Evidence |
| --- | --- | --- |
| Contracts approved by a human | **Met** | All frozen contracts are merged to `main` by the human account (`jamesclancy`). The PRs have no formal GitHub reviews: approval was given by merging. <br>- Ports: #9 (WP-003) <br>- Grammar schema: #10 (WP-006) <br>- DB schema: #11 (WP-005) <br>- GraphQL SDL: #12 (WP-008) <br>- Mapping SDK d.ts and API report: #14 (WP-007) <br>- Tracking keys: #17 (WP-010) <br>CR-001 (`errorsByCode`) is approved and merged in #16. <br>Q-018, Q-023, Q-025 and Q-027 were answered by the gatekeeper on 2026-12-21; none changes a frozen contract before the freeze. |
| ADRs approved by a human | **Met** | ADR-001 to ADR-012 were merged in #4 (WP-009). The gatekeeper accepted the seven due at G0 (ADR-003, 005, 006, 008, 009, 010 and 011) on 2026-12-21, in this PR. ADR-001, 004, 007 and 012 are not due until G1, G2 or G6. ADR-002 is due before the first external release. |
| Local stack boots | **Met** | `pnpm stack:up` then `pnpm stack:health`: all 10 services were healthy 19 s after `up` started, against a 120 s budget. <br>Run on rootless Podman 5.7.0 through its Docker socket, with images already cached. <br>`SPUR_POSTGRES_PORT=15432` and `SPUR_OIDC_PORT=18080` were set because another project on this host holds ports 5432 and 8080. The stack was torn down afterwards. |

## Automated checks on this commit

| Check | Result |
| --- | --- |
| `pnpm verify`: typecheck, lint, test, test:contract, build, license gate, repo checks | Passed. 46 of 46 tasks. License gate: 368 package versions. Repo checks: package.json files, markers, ADRs, verify pipeline, CI workflow. |
| `turbo run typecheck test test:contract --force`, a fresh run with no cache | Passed. 43 of 43 tasks. 1,246 unit tests and 150 contract tests. |
| Contract checks | Passed. <br>- GraphQL schema contract (`@spur/graphql`) <br>- Mapping SDK API report and section 10 example (`@spur/mapping-sdk`, 2 tests) <br>- Grammar schema (`@spur/grammar`, 6 tests) <br>- Port contract suites (`@spur/adapters-local`, 137 tests) <br>- Config snapshot contract (`@spur/config-compiler`, 5 tests) |
| `turbo run test:int --force` against the local stack | Passed. 12 of 12 tasks, 255 tests. <br>- db: 145 <br>- adapters-aws: 80 (includes the TrackingStore suite against DynamoDB Local) <br>- config-compiler: 26 <br>- stack-health: 4 |
| CI on `main` (`b7d8d20`), including osv-scanner and commit checks | Success |
| `TODO` without an id (PR gate 9) | None. The only hit is the repo-checks test fixture `unlinked.ts`. |

## Coverage per package

Thresholds from section 17: grammar and edi-core need 90% lines and branches. All other packages need 80%. `vitest.shared.ts` enforces each threshold on lines, branches, functions and statements, so a package below its threshold fails its `test` task. The edi-core packages start in P1.

| Package | Threshold | Lines | Branches | Functions | Statements | Result |
| --- | --- | --- | --- | --- | --- | --- |
| grammar | 90 | 100% | 95.16% | 100% | 98.90% | Pass |
| domain | 80 | 100% | 97.00% | 100% | 100% | Pass |
| ports | 80 | 100% | 100% | 100% | 100% | Pass |
| mapping-sdk | 80 | 100% | 100% (0 of 0) | 100% | 100% | Pass |
| db | 80 | 91.36% | 92.30% | 95.12% | 92.20% | Pass |
| graphql | 80 | 97.24% | 82.87% | 93.88% | 95.11% | Pass |
| search | 80 | 100% | 99.18% | 100% | 100% | Pass |
| tracking | 80 | 96.71% | 92.14% | 94.78% | 96.65% | Pass |
| config-compiler | 80 | 98.43% | 94.61% | 96.93% | 98.31% | Pass |
| adapters-local | 80 | 98.32% | 95.80% | 97.61% | 97.84% | Pass |
| adapters-aws | 80 | 100% | 95.06% | 100% | 98.29% | Pass |
| apps/api | 80 | 100% | 100% | 100% | 100% | Pass |
| tools/repo-checks | 80 | 99.04% | 86.36% | 96.47% | 96.51% | Pass |
| tools/stack-health | 80 | 99.42% | 89.74% | 94.93% | 98.45% | Pass |
| grammar-packs | n/a | n/a | n/a | n/a | n/a | Coverage disabled: no source yet, only samples (24 tests pass) |

Two packages are close to their threshold:

- graphql branches: 82.87% against 80%.
- repo-checks branches: 86.36% against 80%.

## Holdout results

None. Holdout sets start at G3, and G0 uses none.

## Open change requests

None. CR-001 (`StatsResult.errorsByCode`) is `approved` and was merged in #16.

## Open questions

Q-021 is answered. Q-018, Q-023, Q-025 and Q-027 were answered at G0 and are marked below. The rest are open, each waiting on the spec owner, and each with a conservative reading already in the code:

| Question | Subject | Touches a frozen contract or G0 |
| --- | --- | --- |
| Q-015 | Python-2.0 `argparse` under commitlint; Renovate bot commits fail gate 7 | No |
| Q-016 | Schemas for `grammar.body` and `mapping_test_case.ctx_fixture` | No (domain) |
| Q-017 | `atmoz/sftp` has no version tag (pinned by digest); Podman `AUDIT_WRITE` for ftp | No |
| Q-018 | Grammar schema v1: four readings | **Answered at G0**: all four readings confirmed; AC4 and section 9 reworded |
| Q-019 | No non-retryable code for invalid caller input; proposes `INPUT_INVALID` before WP-313 | No (error catalogue; pinned in contract suites) |
| Q-020 | Configuration schema details: nullability, unique keys, cross-tenant `extends_id` | Already merged in `packages/db/schema` |
| Q-022 | No error code for unauthenticated or unauthorized callers | No |
| Q-023 | `discarded` from `processing` (`StageResult`, `ctx.skip()`) | **Answered at G0**: transition added to section 8; implement in P3 |
| Q-024 | `listCounters(prefix)` has no key or index; uses an admin-only Scan | Yes (`keys.ts`; the reading needs no change) |
| Q-025 | `#` in filenames, control numbers and state keys is rejected | **Answered at G0**: allow `#` in whole-sort-key inputs via a CR before WP-302 |
| Q-026 | `businessRef` and `controlRef` match mode; error code for invalid search input | No (affects section 13 docs) |
| Q-027 | `testIndicator` text to boolean; rules with no published mapping version | **Answered at G0**: `'T'`/`'P'`/null; WP-502 validates on write |
| Q-028 | Snapshot references to inactive partners and channels; read consistency of the compile | No |

## Open PRs not merged

None. All twelve P0 work packages are merged:

| Work package | PR |
| --- | --- |
| WP-001 | #3 |
| WP-009 | #4 |
| WP-004 | #5 |
| WP-002 | #6 |
| WP-003 | #9 |
| WP-006 | #10 |
| WP-005 | #11 |
| WP-008 | #12 |
| WP-007 | #14 |
| WP-011 | #15 |
| WP-010 | #17 |
| WP-012 | #18 |

Dependabot has also run on `npm_and_yarn` updates (ajv, esbuild, minimatch, semver), and its recent runs failed. It has no open PR.

## Sources consulted

- `AGENTS.md`
- Spec sections 17 and 18
- `specs/adr/`, `specs/cr/`, `specs/questions/`, `specs/wp/`
- `docker/README.md`
- Output of `pnpm verify`, `turbo run typecheck test test:contract test:int`, `pnpm stack:up` and `pnpm stack:health`
- `gh pr list`, `gh pr view` and `gh run list` for this repository
