# WP-709: Large-file path: the `large` queue in the engine and worker
Phase: P7 · Packages: packages/ports (`queue.ts` per CR-044, queue contract suite), packages/domain (job schema comment only, if needed), packages/engine (receive routing, deliver routing, large-file cap), packages/adapters-local (memory and ElasticMQ queues), packages/adapters-aws (SQS queue URL for `large`), apps/worker (local consumer, new task entry `src/task/large.ts`), docker-compose (ElasticMQ queue config) · Depends on: WP-301, WP-301b, WP-302, WP-303, WP-307, WP-313, WP-604b, WP-306f
Requirements: section 4 (size cap, "A Fargate path for large files is v1.1"); section 8 stage 1, physical jobs, REQ-ENG-002, REQ-ENG-003, REQ-ENG-008; NFR-06, NFR-08; ADR-007; CR-044
Start condition: CR-044 has `Status: approved`. A builder that finds this unmet reports BLOCKED and stops; the factory's status script reads only WP ids, so it may list this package as ready.

## Goal
Files above the Lambda cap and up to the large-file cap no longer fail. The ingest job stores them as
usual and sends their process job to the new `large` queue (CR-044); a deliver job for a file above the
Lambda cap goes there too. A task entry in `apps/worker` runs exactly one job from its environment with
the same process and deliver handlers and exits 0 on success or non-zero to let the queue retry, so a
Fargate task (WP-709b) can run it. The local worker consumes `large` in process, so the path runs
offline end to end. Files above the large-file cap still fail with `FILE_TOO_LARGE`.

## Inputs
- CR-044 as approved, with its open points; `packages/engine/src/receive/limits.ts` (`maxFileBytesFrom`), the receive sink, the process handler and chunk planning; the deliver job; `packages/ports/src/queue.ts` and its contract suite; ElasticMQ config.

## Deliverables
1. `QueueName` with `large`; the queue contract suite covers it for memory, ElasticMQ and SQS (moto).
2. `SPUR_LARGE_FILE_MAX_BYTES` (default 2 GiB) read like `SPUR_MAX_FILE_BYTES`; the receive sink accepts files up to the large cap and routes by size.
3. Process and deliver job routing by the file's size; chunk jobs always go to `process`.
4. `apps/worker/src/task/large.ts`: reads `SPUR_JOB` (JSON, validated with the domain job schema), builds the adapter set for the runtime, runs the job's handler, exits with the codes above; structured logs only.
5. Local runner consumes `large`.

## Acceptance criteria
- [ ] AC1 A file of Lambda cap plus one byte is stored and its process job goes to `large`; a file at the Lambda cap goes to `process` (NFR-06, CR-044).
- [ ] AC2 A file above the large-file cap fails with `FILE_TOO_LARGE` after store-first rules (NFR-08) as in v1.
- [ ] AC3 Local end-to-end (compose stack, caps lowered for the test): an EDIFACT file above the lowered Lambda cap is scanned by the `large` handler, split into chunk jobs on `process`, and every document is processed once (REQ-ENG-008).
- [ ] AC4 A single-document JSON file above the lowered Lambda cap is parsed and translated by the `large` handler.
- [ ] AC5 A deliver job for an outbound file above the lowered Lambda cap is sent to `large` and delivered.
- [ ] AC6 The task entry exits 0 after a successful job, non-zero after a failure, and a duplicate run of the same job finds no lease and exits 0 (REQ-ENG-003).
- [ ] AC7 An invalid `SPUR_JOB` exits non-zero with `CONFIG_INVALID` and no payload in the log.
- [ ] AC8 The queue contract suite passes for `large` on every adapter (REQ-ARC-003).

## Test plan
Unit tests for routing and the task entry; queue contract suites; a local-stack integration test with lowered caps.

## Out of scope
CDK (WP-709b). Raising CR-040's merge batch `maxBytes`. Fargate for steady-state processing (D-04 stays as decided at G6).

## Size
About 800 to 1,200 changed lines with tests.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
