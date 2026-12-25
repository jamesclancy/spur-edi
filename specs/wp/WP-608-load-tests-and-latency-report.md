# WP-608: Load tests, index seeding and the latency report
Phase: P6 · Packages: tools/load-generator (new `k6/` scripts, `src/seed-index/`, `src/report/`, tests) · Depends on: WP-408, WP-605, WP-606, WP-604b
Requirements: NFR-01, NFR-02, NFR-03, NFR-04, NFR-05, NFR-06, NFR-11; section 17 "Load and chaos" (k6, staging); section 16 table "Verified by"; Q-690

## Goal
The load tests that verify NFR-01 to NFR-06 exist, run offline at small scale against the local stack
in the integration lane, and are ready for the human-run staging runs in the G6 checklist (Q-690):
k6 scripts for sustained and burst intake through `http-in` and for console list and search queries,
the existing TypeScript load generator for SFTP and S3 intake, an index seeder that builds a
90-day synthetic index of the NFR-04 size for query tests, and a report tool that turns a run into
`docs/benchmarks/load-<env>-<date>.md` with p50, p95 and p99 latencies, rates, DLQ counts and pass
or fail per NFR.

## Inputs
- `tools/load-generator` (`spur-load`: steady and burst modes, folder, SFTP, `http-in` and S3 twins, deterministic per `--seed`, send-side latency), WP-408.
- Section 16 targets: NFR-01 10 million documents a day; NFR-02 1,000 documents a second for 15 minutes, no loss, no DLQ messages; NFR-03 p95 under 30 s receive to sent (files up to 1 MB, merge `none`), p99 under 120 s at peak; NFR-04 p95 under 500 ms for filtered lists and searches over 90 days (about 900 million documents); NFR-05 index lag p99 under 5 s; NFR-06 files at the cap and cap plus one byte; NFR-11 API cold start.
- The `SearchIndex` port and adapters (local OpenSearch, signed AWS); the API's `artifacts` and `stats` queries; WP-605 metrics (`IndexLagSeconds`, Lambda `Init Duration`).
- k6 is named in section 5 and section 17; it runs from its pinned container image and is not an npm dependency, so the license gate does not apply; the PR records k6's license.

## Deliverables
1. **k6 scripts** `tools/load-generator/k6/`: `intake-steady.js` (target rate and duration), `intake-burst.js` (NFR-02 profile), `console-queries.js` (a mix of filtered lists, text search and stats for NFR-04, using an API key and persisted documents), each reading target URLs, keys and rates from environment variables, with k6 thresholds matching the NFR targets.
2. **Index seeder** `spur-load seed-index --target local|aws --tenants <n> --days 90 --docs <n>`: writes synthetic `ArtifactIndexDoc`s through the `SearchIndex` port in bulk with realistic field distributions, deterministic per `--seed`; refuses `--target aws` without an explicit `--env` and confirmation flag.
3. **Latency and freshness report** `spur-load report --run <runId|window>`: reads the run's artifacts (receive time, sent time) through the tracking store and search index adapters, computes NFR-03 latencies, reads `IndexLagSeconds` from a supplied metrics export for NFR-05, takes k6 summary JSON for NFR-01, NFR-02 and NFR-04, and writes a Markdown report with pass or fail per NFR and the machine or environment named.
4. **File size check** script for NFR-06: sends a file at the configured cap and one at cap plus one byte through each intake path that supports it and records the outcome (`FILE_TOO_LARGE` for the second).
5. `docs/benchmarks/README.md` section: how to run each test locally and in staging, and which results are G6 evidence (staging only).

## Acceptance criteria
- [ ] AC1 Integration test: `intake-steady.js` runs in the k6 container against the local stack for 30 seconds at a low rate, every file is received and sent, and the k6 summary is parsed by the report tool (NFR-01, NFR-02 harness).
- [ ] AC2 Integration test: the index seeder writes a deterministic set of documents to the local OpenSearch, and `console-queries.js` runs its query mix against the local API with p95 reported (NFR-04 harness).
- [ ] AC3 Unit test: the report computes p50, p95 and p99 receive-to-sent latency from fixture artifacts exactly, excludes schedule wait as NFR-03 defines, and marks each NFR pass or fail against section 16's targets (NFR-03).
- [ ] AC4 Unit test: the report fails NFR-02 when any DLQ count in the input is above zero or any sent file is missing (NFR-02).
- [ ] AC5 Integration test: a file at the cap is processed and one at cap plus one byte ends `FILE_TOO_LARGE` on the folder and S3 paths of the local stack (NFR-06).
- [ ] AC6 The seeder and every staging command refuse `--target aws` without `--env` and the confirmation flag, and nothing in CI uses AWS (Q-690).
- [ ] AC7 Reports name the target and machine, and a report from the local stack is marked "not G6 evidence".
- [ ] AC8 Section 18 minimum "NFR-01 to NFR-10 measured": this package gives the harness for NFR-01 to NFR-06 and NFR-11, WP-608b for NFR-08 and NFR-09, WP-608c for NFR-10 and the restore drill of NFR-12, and WP-605 the SLO metrics of NFR-07; the staging measurements are G6 checklist steps (Q-690).

## Test plan
- Unit tests for the report and seeder; integration tests with Testcontainers (k6 image pinned) against the compose stack under `test:int`.

## Out of scope
- Chaos and fault tests (WP-608b); cost and security review (WP-608c); holdout set D (WP-608d). Running at design scale or in staging (Q-690, G6 checklist).

## Size
About 900 to 1,300 changed lines with tests.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
