# WP-608d: Holdout runner `--target aws` for set D
Phase: P6 · Packages: tools/holdout-runner (new `src/aws/` target, CLI options, tests) · Depends on: WP-606b, WP-607, WP-604b, WP-314, WP-314m
Requirements: section 17 "Holdout scenarios" (set D, full AWS staging), "Phase gates" (G6: 100% critical, 98% overall); section 6 `tools/holdout-runner` ("runs holdout scenarios against local or AWS"); `specs/holdout-format.md` "Running" (`--target aws`, staging, G6); REQ-API-009, REQ-API-011, REQ-SEC-001; Q-253, Q-287 points 5 and 6, Q-690, Q-698

## Goal
`spur-holdout run --target aws` runs scenarios against a deployed staging environment instead of
exiting with code 2. For each scenario it creates a fresh tenant with an admin API key through the
`create-tenant` command (Q-698), imports the scenario bundle through the API (`createUpload`,
`previewConfigImport`, `applyConfigImport`, as WP-607 does), binds twin channels to the staging twin
endpoints named in a target config file, drops inbound files on those twins, and reads artifacts
through the API (`artifacts` from the index, `artifact` and `trace` from the tracking store) to
check the expectations. The code paths are the local target's (the target is an interface). It is
proven offline by running the `aws` target against the local API as a stand-in remote target; the
staging run itself is in the G6 checklist (Q-690). The runner never reads scenarios into this
repository and still refuses a scenario path inside its checkout.

## Inputs
- `tools/holdout-runner/src/local/target.ts` (the target interface, `createTenant`), `local/env.ts` (`SPEC-Q-287` point 5 marker), the CLI (`--target local|aws`).
- WP-606b (`create-tenant` with `apiKeyName`), WP-607 (bundle upload and import client, persisted documents), WP-604b (adapters for invoke).
- `specs/holdout-format.md` (manifest, twin channels, compare rules, report).

## Deliverables
1. **Target config**: `--target-config <file>` (YAML or JSON, Zod-validated): API URL, the `migrate` function name and region, the staging runner user's email, twin endpoints per twin kind; no secrets in the file (keys come from the environment).
2. **`aws` target**: implements the target interface with tenant creation through the invoke helper, bundle import and actions through GraphQL with the tenant's API key (persisted documents), artifact reads through `artifacts`, `artifact` and `trace`, and twin access through the configured endpoints.
3. **Report**: unchanged format, with the target named; failures by scenario and symptom only.
4. **CLI**: `--target aws` requires `--target-config`; the `SPEC-Q-287` exit is removed.
5. **Offline proof**: a test target configuration that points the `aws` target at the local API, a local `create-tenant` stand-in that calls the same repository function as WP-606b, and the compose twins.

## Acceptance criteria
- [ ] AC1 Integration test: a small fixture scenario set written for this test (not holdout scenarios) runs with `--target aws` against the local API stand-in and produces the same pass and fail results as with `--target local` (section 6, holdout format "Running").
- [ ] AC2 Each scenario gets its own tenant and API key through the `create-tenant` path; no two scenarios share a tenant, and the key is never printed or written to the report (REQ-SEC-001, Q-698).
- [ ] AC3 Artifacts are read only through the API on the `aws` target (`artifacts`, `artifact`, `trace`), and a state the index has not caught up with is still seen through `artifact` (REQ-API-011, Q-287 point 6).
- [ ] AC4 `--target aws` without `--target-config`, or with an invalid one, exits 2 naming the problem; a scenario path inside the repository is still refused (holdout format "Running").
- [ ] AC5 The report states the target and keeps failures to scenario name and symptom (section 17).
- [ ] AC6 No CI job runs the `aws` target against AWS (Q-690).

## Test plan
- Unit tests for config parsing and the target's API client with a fake fetch; the AC1 integration test on the compose stack with fixture scenarios created inside the test.

## Out of scope
- Deploying staging twins or the partner simulator to AWS (a human step listed in the G6 checklist). Writing or reading holdout scenarios. Running set D (G6, Q-690).

## Size
About 800 to 1,200 changed lines with tests.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
