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
- Sets: A engine on local stack (P3), B channels through digital twins (P4), C console journeys (P5), D full AWS staging (P6), E P8 features on the local stack: event webhooks received by a twin, synchronous validate and translate calls, MCP tool calls by a scripted MCP client (no assistant), and console journeys for onboarding, archive and invitations (P8, CR-093). Each scenario is tagged `critical` or `standard`.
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
| G7 | P8 (v1.2), measured on the P8 build (WP-838): (1) holdout set E, including its MCP scenarios: 100% critical, 95% overall; holdout set D re-run on staging: 100% critical, 98% overall. (2) Access: the cross-tenant suite (REQ-SEC-001) and the cross-scope suite (REQ-SEC-015) pass for every query and action path, the new ones included; the invitation tests (wrong, reused, revoked, expired token, other email, other tenant's provider), the tenant identity provider binding tests and the member removal tests (removed user and their keys refused at once) pass. (3) Webhooks: the destination suite refuses every RFC 6890 range at connect time, including after a DNS answer changes and on a redirect; a reference verifier accepts every signature, also during rotation, and rejects a changed body and an old timestamp; no event carries payload content (schema test). (4) MCP: no payload fields unless the tenant opted in, and every payload read audited (contract test: no operation reaches a payload field without the setting check; API tests: refused with the setting off, for Viewers, and right after it is turned off); no tool takes a tenant id; write tools are refused without a human confirmation and below Operator; every tool call has one audit entry; the rate limit answers `RATE_LIMITED`; the hosted server rejects tokens with the wrong issuer, audience or tenant. (5) The P8 security review is signed off with no open high or critical finding; license and osv gates pass, the MCP SDK included. (6) Visual mapper: the generate-and-compare property test runs 1,000 cases in CI and 100,000 nightly with no behaviour difference; the accessibility audit has no serious issues. (7) Synchronous translate of a 100 KB document: p95 under 2 seconds on staging. |
| G8 | P9 (user documentation and starter kit), measured on the P9 build (WP-911); no new holdout set: (1) `pnpm docs:build` passes from a clean checkout, link check included; the license and osv gates pass with the docs site's one dependency (`marked`, Q-1123). (2) The generated reference is current (staleness test) and covers every registered channel type and direction, every envelope profile variant and every error code (REQ-WEB-009, REQ-ENG-007). (3) Every console help link resolves to a guide page and anchor (link-map test); the guide served under `/docs` loads signed out, runs no script, and has no serious accessibility issue in either theme (REQ-WEB-007). (4) Executable documentation passes: the getting-started stack journey, every cookbook recipe and its test cases, the envelope examples, the filename template examples, the webhook verifier example against the real signer, the UN/EDIFACT walkthrough over invented fixtures, and the tests that tie the guide to the CLI usage, the bundle file list, the onboarding flow's steps, the role rules and the MCP manifest. The guide covers the topics of the P9 backlog entry plus onboarding, access management, webhooks, the synchronous API, the MCP server and getting grammars (Q-1124). (5) The starter kit imports into an empty tenant with only creates and no ambiguity, imports beside the development seed with no deletes, builds byte-identically, and its sample files produce the expected outputs on the local stack. (6) A person new to Spur reaches a delivered file with the getting-started tutorial within 15 minutes of a healthy local stack (`docs/runbooks/g8-verification.md`). (7) The console's UN/EDIFACT directory import (WP-915 to WP-918, WP-920): the importer's goldens and D96A fingerprint are unchanged; the directory layout and release are detected from the files with no release table, and an invented release no table knows imports; missing, ambiguous and mismatched inputs are refused with what was found and what is missing; service segments come only from the input and the manifest records their origin; an invented directory zip imports into one tenant only, with nothing uploaded; the zip limits refuse bomb, depth, count and path-traversal fixtures; `.EXE` members are never run; `fflate` passes the license gate in the console. (8) Clean room and accuracy: the clean-room scan passes; examples and the kit use invented data only, with no ASC X12 transaction set (ADR-012) and no UNECE directory text (Q-1095); every guide page is in the accuracy review with no unrecorded contradiction; no page calls the product released or production-ready (Q-1092). |
| G9 | P10 (public landing page), measured on the P10 build (WP-1005); no new holdout set: (1) `pnpm docs:build`, `pnpm landing:build` and the console build pass from a clean checkout; the landing build is deterministic; every guide link on the page resolves to a page and anchor in the guide index; no new dependency enters the lockfile (license and osv gates pass). (2) The page holds the five parts of REQ-WEB-019 in order; its role table matches the console's role rules and the section 15 matrix (test); get started links only the first route, the starter kit and the guide home (Q-1163). (3) Served by the console signed out (REQ-WEB-018, Q-1160): security headers set, no cookie, no script runs, every request goes to the console's origin (no trackers, analytics, fonts or CDNs); `/` and tenant paths unchanged. (4) Accessibility: axe finds no WCAG 2.2 AA violation in light or dark; every link and clip control is keyboard reachable with visible focus; the diagram has a text equivalent; clips are muted, never autoplay, have a caption and text alternative, and show their poster under reduced motion (Q-1161); a manual keyboard and screen-reader pass is recorded (`docs/runbooks/g9-verification.md`). (5) Size budget of Q-1162 met per theme: HTML, CSS and stills, and the clip budget (at most 4 clips, each under 1.5 MB and 20 seconds, under 5 MB in total; as confirmed by the spec owner). Every screenshot and clip comes from `pnpm landing:shots` against the starter kit and matches its manifest; the set was regenerated from the reviewed commit; no new dependency was added for clips (REQ-WEB-020, Q-1161). (6) Claims and clean room: every statement is in the claims register with evidence and in the review table; examples use invented data only, with no ASC X12 transaction set (ADR-012) and no UNECE directory text (Q-1095); the clean-room scan passes; nothing calls the product released or production-ready (Q-1092). |
