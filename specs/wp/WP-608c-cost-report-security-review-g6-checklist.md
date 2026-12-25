# WP-608c: Cost reporting, security review evidence and the G6 checklist
Phase: P6 · Packages: infra/cdk (cost report resources, budget, IAM audit test), tools/cost-report (new), docs/security (new), docs/runbooks (`g6-verification.md`) · Depends on: WP-605, WP-606, WP-608, WP-608b, WP-609
Requirements: NFR-10, NFR-12, REQ-SCR-014 and D-05 (as a G6 checklist step only), REQ-SEC-001..013, REQ-SEC-010, REQ-SEC-011; section 16 (NFR-10: cost per million documents reported daily, budget fixed at G6 from the load test, then alarmed); section 17 G6 ("security review signed off"); Q-690

## Goal
Cost per million documents can be reported daily from the Cost and Usage Report and the
`DocumentsParsed` metric, and a budget alarm is ready to be armed once G6 fixes the number. An IAM
audit test runs over every synthesized stack. A security review document maps each REQ-SEC
requirement to its evidence (tests, CDK assertions, CI gates) for the human sign-off at G6. One
checklist, `docs/runbooks/g6-verification.md`, lists every step that needs a real account (Q-690),
who runs it, and what result goes into the G6 report.

## Inputs
- Tags `spur:env` and `spur:component` (WP-601), the analytics bucket and Athena workgroup (WP-609), the dashboard and alarm topic (WP-605), load and chaos reports (WP-608, WP-608b).
- Section 15 requirements and the tests that already prove them (cross-tenant suites, destination policy, sandbox escape suite, SBOM and osv gates).

## Deliverables
1. **Cost data**: CDK resources for a Cost and Usage Report (CUR 2.0 data export, Parquet) into a prefix of the analytics bucket with an Athena table, and activation notes for the cost allocation tags (tag activation is an account action in the checklist).
2. **`tools/cost-report`**: `spur-cost daily --env <name> --date <d>` runs an Athena query (through an `adapters-aws` helper) for that day's cost by `spur:component`, reads that day's `DocumentsParsed` sum, and prints cost per million documents; unit-tested on fixture query results; `--dry-run` prints the query.
3. **Budget**: an AWS Budgets budget per environment with the alarm topic as subscriber, threshold from config; when the config value is unset the budget is not created (G6 fixes it, NFR-10).
4. **IAM audit test**: walks every stack of every environment and fails on `Resource: "*"` outside the allow-list, on wildcard principals, and on any function sharing a role (REQ-SEC-011); consolidates the per-stack helper of WP-602.
5. **Security review** `docs/security/v1-review.md`: a table of REQ-SEC-001 to REQ-SEC-013 with the tests, assertions or gates that prove each, open risks, and a sign-off block for the human reviewer; a repo check fails if a requirement row is missing or cites a test name that does not exist.
6. **G6 checklist** `docs/runbooks/g6-verification.md`: deploy to `test` and `staging`; sign-in (WP-603b); `test:aws` contract suites (WP-604); bundle round trip between accounts (WP-607); holdout set D (WP-608d); load and chaos runs (WP-608, WP-608b); restore drill (NFR-12); cost report and budget; tag activation; and the WP-610 step (Q-690 decision): an opt-in run of `tools/script-bench` on a 1,024 MB arm64 Lambda in the test account (REQ-SCR-014), the committed report, the D-05 decision recorded in ADR-004, and, if the budget is missed, a note that the isolated-vm fallback must then be planned; plus the sandbox load-stability checks WP-610's row names. Each step: command, who, expected result, where the evidence goes.

## Acceptance criteria
- [ ] AC1 Unit test: given fixture Athena rows and a `DocumentsParsed` sum, `spur-cost daily` prints the cost per million documents and the breakdown by component exactly (NFR-10).
- [ ] AC2 The CUR export writes Parquet into the analytics bucket with KMS encryption, and an Athena table points at it (NFR-10).
- [ ] AC3 With a budget threshold in config the budget exists and notifies the alarm topic; without one it is absent (NFR-10).
- [ ] AC4 The IAM audit test covers every stack of every environment and fails on a planted wildcard resource, a wildcard principal and a shared role (REQ-SEC-011).
- [ ] AC5 The security review lists every REQ-SEC id from 001 to 013, each with at least one evidence item; the repo check fails when an id is missing or a cited test name is not found in the repo (section 17 G6).
- [ ] AC6 The G6 checklist lists each real-account step named in Q-690 and in the WP-601 to WP-609 acceptance criteria that point to it, each with command, owner and expected result (Q-690).
- [ ] AC7 No CI workflow runs `spur-cost` or any real-account step (Q-690).
- [ ] AC8 The checklist contains the WP-610 step: the exact `tools/script-bench` command for a 1,024 MB arm64 Lambda, marked opt-in and human-run, the report path, where the D-05 decision is recorded (ADR-004) and what happens if the budget is missed; it is not a CI job and no P6 work package builds it (Q-690, section 18 WP-610, Q-251).

## Test plan
- Unit tests for the cost tool; infra assertion tests; repo checks for the review and checklist.

## Out of scope
- Building anything for WP-610 beyond its checklist step; deploying the benchmark Lambda (human-run, Q-690).
- Fixing the budget number (G6). Performing the security sign-off (human). Running any step in a real account (Q-690).

## Size
About 800 to 1,200 changed lines with tests and docs.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
