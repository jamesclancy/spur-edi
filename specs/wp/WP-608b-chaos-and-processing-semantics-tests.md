# WP-608b: Chaos and processing-semantics tests
Phase: P6 · Packages: tools/load-generator (new `src/chaos/`), apps/worker (integration tests only, under `test/chaos/`) · Depends on: WP-608, WP-314n, WP-301, WP-315
Requirements: NFR-02, NFR-08, NFR-09, REQ-TRK-002, REQ-ENG-002..009; section 17 "Load and chaos" (duplicate deliveries, killed workers, slow channels); Q-257, Q-690, Q-705

## Goal
The chaos part of G6 has a proven offline suite and a scripted staging procedure. Offline, at larger
scale than the holdout scenarios, the local stack runs files through the worker while the suite
duplicates job deliveries, kills the worker process mid-job, and slows or breaks partner twins; it
then proves no file is lost (NFR-08), no artifact is duplicated and the write budget holds (NFR-09,
REQ-TRK-002), and no DLQ message remains. For staging, `spur-load chaos` scripts the levers Q-705
allows (reserved concurrency to zero and back, DLQ redrive, slow partner persona, the same file sent
twice), each with a dry-run mode that prints the AWS calls it would make; the human runs them (Q-690).

## Inputs
- Fault-injecting adapters and fault steps (WP-314n), the local worker (`pnpm dev`, WP-310), the memory and local adapter sets, the write-count test helpers of REQ-TRK-002.
- Q-257 (send before flip; stuck-lease sweep re-sends), CR-031 (exact run counts), Q-705 (levers).

## Deliverables
1. **Offline suite** `apps/worker/test/chaos/` (integration tag): (a) duplicate delivery: every job delivered twice and some three times; (b) killed worker: the worker process is killed at random points of ingest, process, flush and deliver and restarted; (c) slow and flaky twins: the SFTP and HTTP twins delay and drop connections. Each runs a few hundred files of mixed sizes and checks: every inbound file is in the payload store before its source is acknowledged or removed (NFR-08), each expected outbound file exists once, no artifact id is duplicated, run counts are exact, write units per document stay within REQ-TRK-002, no queue holds a dead-lettered job.
2. **Staging scripts** `spur-load chaos <lever> --env <name> [--dry-run]`: `throttle` (set a job function's reserved concurrency to 0 for a duration, then restore the configured value), `redrive` (move DLQ messages back to the source queue), `slow-partner` (start the slow persona), `duplicate-file` (send the same file twice on a channel). Uses `packages/adapters-aws` helpers for the AWS calls (no SDK import in `tools/`, AGENTS.md); `--dry-run` prints the calls and changes nothing.
3. A chaos section in `docs/runbooks/g6-verification.md` input (the checklist itself is WP-608c): what to run in staging and what to record.

## Acceptance criteria
- [ ] AC1 Duplicate delivery: with every job delivered at least twice, the outbound files equal those of a clean run, no artifact is duplicated, and run counts are exact (NFR-09, REQ-ENG-003, CR-031).
- [ ] AC2 Killed worker: with the worker killed at random points in each stage and restarted, every inbound file is processed to its expected end state, and no inbound file is acknowledged or removed from its source before it is stored (NFR-08, Q-257).
- [ ] AC3 Write budget: write units per document in the duplicate and kill runs stay within REQ-TRK-002's limits for the run's file shapes, counting re-runs (REQ-TRK-002).
- [ ] AC4 Slow and flaky twins: deliveries retry on the backoff schedule and every file is sent once the twin recovers; no DLQ message remains (NFR-02, REQ-ENG-006).
- [ ] AC5 Unit test: each staging lever in `--dry-run` prints the exact calls (function, queue, values) and makes none; `throttle` always restores the configured concurrency, including after an interrupt (Q-705).
- [ ] AC6 No product code gains a fault flag; the suite uses only test adapters and process control (Q-705).

## Test plan
- Integration tests on the compose stack, seeded for repeatability; unit tests for the staging scripts with a fake AWS helper.

## Out of scope
- AWS Fault Injection Service (Q-705). Load at design scale (WP-608). Running in staging (Q-690).

## Size
About 900 to 1,300 changed lines with tests.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
