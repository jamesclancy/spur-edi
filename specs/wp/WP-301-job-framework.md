# WP-301: Job framework: leases, commit order, retries, tracing, chunk planning
Phase: P3 · Packages: packages/engine (new) · Depends on: WP-003, WP-004, WP-010, WP-012, WP-113
Requirements: REQ-ENG-001, REQ-ENG-002, REQ-ENG-003, REQ-ENG-004, REQ-ENG-005, REQ-ENG-007, REQ-ENG-008, REQ-ENG-009, REQ-ARC-001, REQ-ARC-005, REQ-CON-003, REQ-CON-004, REQ-CON-006, REQ-CON-007, REQ-CON-008, NFR-09; section 8 "Physical jobs", "Idempotency and leases"; section 16 "Observability"; Q-191, Q-218

## Goal
`packages/engine` exists and gives every stage the same safe skeleton. A job handler built with the framework validates the job message with Zod, takes the lease with one conditional update, loads the artifact and the tenant's config snapshot, runs the stage body, and commits in the fixed REQ-ENG-005 order (amended by Q-257): payload objects, child items and links, side effects, the next jobs, then the parent's conditional flip. A duplicate delivery is acknowledged and stops; a crash at any step is repaired by re-running the job. Batches of up to 10 messages come back with a partial batch response. Retryable failures are redelivered; a stage that still fails after its retries ends `error` with a catalogue code. Logs carry the correlation fields, `traceparent` travels from job to job, and stage metrics are emitted. The package also holds the chunk planner: from an envelope scan it cuts a file into byte-range chunks of at most 500 documents and 4 MiB (REQ-ENG-008, Q-218), which the receive stage (WP-302) uses to fan out chunk jobs.

This is the first package on the end-to-end path. Every other P3 stage builds on it.

## Inputs
- Section 8 "Physical jobs", "Artifact status", "Idempotency and leases", "Error codes"; section 4 ports; section 16 metrics and traces; section 7 tracking items and REQ-TRK-001.
- `@spur/ports`: `JobQueue`, `JobHandler`, `ReceivedJob` (partial batch response), `TrackingStore` (`takeLease`, `writeChildren`, `commitSideEffects`, `completeStage`, `appendEvents`), `BlobStore`, `ConfigSnapshots`, `Clock`. All frozen; read only.
- `@spur/domain`: `jobMessageSchema` (REQ-ENG-002), `STATUS_TRANSITIONS`, `SpurError` and the error catalogue with `retryable` flags (REQ-ENG-007), id helpers (UUIDv5 derivation, REQ-CON-007).
- WP-010 memory and DynamoDB tracking adapters; WP-003 memory queue and blob store (the queue redelivers and counts `receiveCount`).
- WP-012 `createSnapshotLoader` from `@spur/config-compiler` (workers load snapshots by version).
- WP-113 envelope scan fast path (`scanEnvelope` on the EDIFACT and X12 codecs) for chunk planning.
- Decisions: Q-218 (split by document byte range plus a 4 MiB byte guard; the parse stage tokenizes one document at a time), Q-191.

## Deliverables
- `packages/engine/` (new, `@spur/engine`, MIT, ESM), depending on ports, domain, tracking types, config-compiler and edi-core only. No AWS SDK (REQ-ARC-001); the REQ-CON-002 lint boundary keeps it that way.
- `defineStageHandler({ queue, stage, run })`: returns a `JobHandler` for one queue. Per message it:
  - parses the job with `jobMessageSchema`; an invalid message is logged (no payload) and dropped, not retried;
  - takes the lease (`takeLease`, 5 minutes, REQ-ENG-003); `null` means a duplicate delivery: acknowledge and stop;
  - loads the tenant snapshot through the snapshot loader, cached by version;
  - calls the stage body with a `StageContext` (artifact, snapshot, adapters, clock, logger, metrics, trace, child-id helper);
  - commits the body's `StageOutcome` in the REQ-ENG-005 order through one `commitStage` helper (payload, children, side effects, send next jobs, then flip; Q-257), every step idempotent;
  - returns failed message ids for the partial batch response (REQ-ENG-009).
- Retry policy: a `SpurError` whose code is `retryable` (or any non-`SpurError`, treated as `INTERNAL`) fails the message so the queue redelivers it, up to the attempt limit; at the limit, or for a non-retryable code, the artifact completes with `status: 'error'` and the error, and an `error` event is appended. The limit is below the queue's `maxReceiveCount` of 5, so the artifact is marked before a DLQ move.
- `createEngineHandlers(deps)`: the handler registry, one entry per queue. Each stage package registers its handler here, so `apps/worker` (WP-301b, WP-310) needs no change when a stage lands; a queue with no handler yet is reported as such.
- `childId(parentId, stage, index)`: UUIDv5 per REQ-ENG-004 and REQ-CON-007.
- `sendJobs(queue, jobs)`: batches of at most 10 (REQ-ENG-009); never one call per document.
- Trace context: a `traceparent` for each outgoing job, a child of the incoming one (W3C Trace Context, no new dependency); the trace id stays the same across a file's stages.
- Structured logger wrapper adding `tenantId`, `runId`, `artifactId`, `stage`, `traceId` (REQ-CON-008); never payload content.
- Metrics helper writing EMF-shaped JSON lines in namespace `Spur` for the section 16 names (`StageDurationMs`, `Errors` by code, and the per-stage counters stages emit later), through an injectable sink so tests can read them.
- `planChunks(input, editype)`: uses the codec's envelope scan to return `JobChunk` ranges (`index`, `offset`, `length`) that never split a document and keep each chunk at most 500 documents and at most 4 MiB, unless one document alone is larger, in which case that document is its own chunk (REQ-ENG-008, Q-218). Non-EDI editypes and inputs without a scan return one chunk covering the file.
- `README.md`: the handler skeleton, the commit order, the retry rules and how a stage adds itself. It also lists the re-run gaps Q-257 records: run counts, state writes and repeated events.

## Acceptance criteria
- [ ] AC1 A job message with an unknown key, a bad `traceparent` or a missing field is rejected by the schema, logged without payload, and not retried (REQ-ENG-002, REQ-CON-003).
- [ ] AC2 The same job delivered twice, concurrently and in sequence, runs the stage body once; the second delivery finds no lease and is acknowledged (REQ-ENG-003, NFR-09).
- [ ] AC3 A lease whose `leaseUntil` has passed can be taken again, and the re-run produces no duplicate children, links or events (REQ-ENG-003, REQ-ENG-004).
- [ ] AC4 A test that crashes the handler after each commit step in turn (payload written; children written; side effects committed; jobs sent; parent flipped) and then re-runs the job ends with exactly the artifacts, links, objects and outputs of an uninterrupted run. A re-put of its own payload key that fails with `CONFLICT` counts as already written, and the stored object is kept (REQ-ENG-005, NFR-09, Q-257).
- [ ] AC4a Jobs are sent before the parent's flip. A crash after the send and before the flip leaves the parent `processing` with its lease. Once the lease expires, the job is re-run (simulating the WP-311 sweep), the parent reaches `ok`, and every child is processed exactly once: no child artifact, link or chunk object is lost or duplicated, and the repeated child jobs are acknowledged without running (REQ-ENG-003, REQ-ENG-004, REQ-ENG-005, Q-257).
- [ ] AC5 Child ids are UUIDv5 of parent id, stage and index, so two runs give the same ids (REQ-ENG-004, REQ-CON-007).
- [ ] AC6 A batch of 10 where messages 3 and 7 fail returns exactly those two message ids; the other eight are committed (REQ-ENG-009).
- [ ] AC7 A retryable failure is redelivered; after the attempt limit, the artifact is `error` with the code and an error event; a non-retryable failure goes to `error` at once. Neither reaches the DLQ in the memory queue test (REQ-ENG-007, section 8 retry rule).
- [ ] AC8 Status changes go only through the domain state machine; an illegal move throws `ILLEGAL_TRANSITION` (REQ-ENG-001).
- [ ] AC9 Jobs sent for 25 children go out in three batch sends (10, 10, 5) (REQ-ENG-009).
- [ ] AC10 Outgoing jobs carry a `traceparent` with the incoming trace id and a new parent id; every log line has the five correlation fields (REQ-CON-008, section 16).
- [ ] AC11 `planChunks` on an EDIFACT file of 1,200 small messages gives 3 chunks of at most 500 documents; on an X12 file of 9 MiB with 40 transaction sets it gives chunks under 4 MiB that never split a transaction set; on a single 5 MiB document it gives one chunk; on CSV it gives one chunk (REQ-ENG-008, Q-218).
- [ ] AC12 Time comes only from the `Clock` port; `Date.now()` is absent outside adapters (REQ-CON-006).
- [ ] AC13 `packages/engine` keeps 80% lines and branches (section 17).

## Test plan
- Unit tests in `packages/engine/test/framework/` with the memory tracking store, memory queue, memory blob store and a fake stage body; a crash-injection wrapper around the adapters for AC4; a duplicate-delivery wrapper that delivers each message twice for AC2 and AC3.
- Chunk planner tests with generated EDIFACT and X12 inputs built from the sample grammars in `packages/grammar-packs/samples` (invented X12 sets only, Q-007).
- Test names carry ids, for example `REQ-ENG-003 duplicate delivery runs the stage once`.

## Out of scope
- Any stage body (receive WP-302, parse WP-303, translate WP-305, envelope WP-306, deliver WP-307).
- Lambda entry points and SQS event parsing (WP-301b); the local process that consumes all queues (WP-310).
- Housekeeping sweeps that re-send jobs for expired leases (WP-311).
- Changing `packages/ports`, `packages/tracking/src/keys.ts` or the job message schema: raise a CR instead.

## Size
About 1,300 lines with tests. If the crash-injection suite pushes it past 1,500, move AC4's suite into WP-301b.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
