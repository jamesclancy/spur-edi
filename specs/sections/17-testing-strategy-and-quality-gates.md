# 17. Testing strategy and quality gates

Correctness is judged by tests the builders did not write for themselves: golden files from public standards, property-based round trips, and holdout scenarios the builders never see. Every PR passes the same automated gates; every phase passes a human gate.

## Test layers

| Layer | Tool | Scope | Bar |
| --- | --- | --- | --- |
| Unit | Vitest | Pure packages: domain, edi-core, grammar, engine logic | edi-core and grammar 90% lines and branches; others 80% |
| Property | fast-check | Generate trees from grammars, serialize, parse, compare | 1,000 cases per grammar in CI, 100,000 nightly |
| Golden | Vitest snapshots of files | `packages/test-fixtures/<editype>/<case>/` with input, expected tree, expected output | Changes only via `pnpm golden:update`, explained in the PR |
| Contract | graphql-inspector, API Extractor, JSON Schema | GraphQL schema, mapping SDK d.ts, grammar schema, port contract suites | No unapproved breaking change |
| Integration | Vitest, Testcontainers | Job handlers with Postgres, DynamoDB Local, OpenSearch, the local S3 server, ElasticMQ; cross-tenant tests | All stages, all channel adapters against twins |
| Sandbox | Vitest | Escape and resource-limit suite (REQ-SCR-015) | 100% contained |
| End to end | Playwright | Key journeys on the local stack | Sign in, configure a route, drop a file, see it sent, retry an error, publish a mapping |
| Holdout | `tools/holdout-runner` | Scenarios in a separate repo | Gate thresholds below |
| Load and chaos | k6, fault-injecting adapters | Staging; duplicate deliveries, killed workers, slow channels | NFR-01 to NFR-08 |

## Holdout scenarios

- Stored in `spur-holdout`, readable by the integrator and humans only. Builders never get it in context.
- Each scenario is a folder: a config bundle, inbound files with the twin channel to drop them into, and expected results: outbound files (byte or semantic compare), artifact states, acknowledgement states, error codes, and a time budget.
- Sets: A engine on local stack (P3), B channels through digital twins (P4), C console journeys (P5), D full AWS staging (P6). Each scenario is tagged `critical` or `standard`.
- The runner prints a pass-rate report per set that goes into the gate review. Failures are reported by scenario name and symptom only, so builders fix behaviour rather than fit a test.

## Digital twins

`tools/partner-simulator` runs configurable partner personas over the local channel containers:

- RetailCo: sends EDIFACT ORDERS D96A over SFTP, expects INVOIC and CONTRL back.
- BigBox: sends X12 850 through the AS2 stub, expects 855, 856, 810 and 997.
- FlatFile Inc: posts CSV orders to http-in, expects JSON confirmations by webhook.
- Chaos Partner: wrong separators, duplicate files, reused control numbers, late or rejecting acknowledgements, slow and flaky SFTP.

## PR gates (all required)

1. `pnpm typecheck` and `pnpm lint`.
2. Unit, property and integration tests for affected packages (Turborepo affected graph).
3. Coverage thresholds above.
4. Contract checks.
5. License allowlist: MIT, MIT-0, Apache-2.0, BSD-2-Clause, BSD-3-Clause, ISC, 0BSD, CC0-1.0, Unlicense, MPL-2.0 (unmodified), BlueOak-1.0.0 (Q-710). Anything else, including GPL, AGPL, LGPL, SSPL and unknown, fails. Every allowed license is compatible with releasing Spur under MIT; MPL-2.0 files keep their own license.
6. osv-scanner: no high or critical findings without a recorded exception.
7. Commit check: every commit message and the PR title pass commitlint (Conventional Commits); author and committer are the human account; no AI co-author trailers or AI attribution. CR-045: Dependabot's exact GitHub App identity (`dependabot[bot] <49699333+dependabot[bot]@users.noreply.github.com>`) may author and commit dependency updates; commitlint skips its signed-off `deps` bump commits and its PR titles. Its commits still fail on AI trailers or attribution.
8. Reviewer agent verdict that cites evidence (test names) for each acceptance criterion.
9. No `TODO` without a work package or question id.

## Phase gates

| Gate | Pass condition |
| --- | --- |
| G0 | Contracts and ADRs approved by a human; local stack boots |
| G1 | Golden suite green for all v1 editypes; D96A pack generated and validated; property tests green nightly |
| G2 | Sample mappings pass; sandbox suite 100%; REQ-SCR-014 benchmark run and reported (the budget decision, D-05, moves to P6 in WP-610; Q-251) |
| G3 | Holdout set A: 100% critical, 95% overall |
| G4 | Holdout set B: 100% critical, 95% overall |
| G5 | Holdout set C: 100% critical; accessibility audit has no serious issues |
| G6 | Holdout set D: 100% critical, 98% overall; NFR load and chaos results within target; security review signed off |
