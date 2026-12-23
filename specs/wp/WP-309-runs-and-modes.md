# WP-309: Runs and run modes: event, manual, retry, reprocess, resend
Phase: P3 · Packages: packages/engine (runs) · Depends on: WP-302, WP-303, WP-305, WP-306, WP-307, WP-315
Requirements: REQ-ENG-001, REQ-ENG-002, REQ-ENG-005, REQ-ENG-015, REQ-TRK-003, REQ-API-009; section 8 "Run modes", "Artifact status"; section 7 run and run counter shard items; Q-051, Q-106, Q-256

## Goal
Every piece of work belongs to a run. The engine exposes run functions that the channels, the API (WP-504) and the CLI (WP-310) call, each creating a run item and returning it at once (REQ-API-009):
- **Event**: a pushed or watched file (`localdir` watch, `s3` inbox event, `http-in` POST, AS2 or SES inbound) gets a run with trigger `event`, and the channel calls the WP-302 sink with its id.
- **Manual**: `runRoute` (polls the route's inbound channels now, through WP-309b's poll function once it lands; until then it fails with `CONFIG_INVALID` naming the missing mode) and `submitInbound` (receives one uploaded file through the sink).
- **Retry**: requeues each selected `error` artifact at its failed stage with the current configuration (`error -> queued`, then a job at that stage).
- **Reprocess**: marks the selected inbound files' descendants `superseded` and restarts each file at parse with the current configuration, as a fresh lineage branch.
- **Resend**: delivers the same bytes of selected sent files again, optionally to another channel, recorded as a new delivery.
Run counts (`pending`, `ok`, `error`) live in 16 shards and are summed on read (REQ-TRK-003). A run completes when its pending count reaches zero; the completion signal is what `per-run` merging (WP-306b) waits for.

With this package the stages are wired into one flow: a file received by an event run is parsed, translated, enveloped and delivered. It is the last engine package on the end-to-end path before the local runner (WP-310).

## Inputs
- Section 8 "Run modes" and "Artifact status"; section 7 run items and counter shards; section 13 actions that return a `Run` (read only; WP-504 serves them).
- `TrackingStore` run methods (`createRun`, `addRunCounts`, `getRunCounts`, `completeRun`), `transitionStatus`, `listChildren`, `writeChildren`.
- WP-302 sink; WP-303, WP-305, WP-306 process job; WP-307 deliver job; WP-301 framework.
- Q-051 (the poll fan-out stays in the engine), Q-106 (`http-in` run id and artifact id hand-off), Q-256 (shape of the ingest job for polls; WP-309b).
- WP-504 expects "run functions for manual, retry, reprocess and resend" from this package; keep their signatures plain (tenant id, ids or inputs, actor) and return the `Run`.

- CR-031 (approved 2026-12-23) and WP-315: the tracking store keeps the counts. Follow the CR's "Completing a run" and "Effects on other packages" sections.

- Q-266 (decided by the spec owner, 2026-12-23): the readings are kept. An unknown partner or a missing grammar fails the whole file, so a retry after the configuration is fixed parses all of it. A wrong UNT or SE fails only its document. Error details name the place, never the value. This package sets `specs/questions/Q-266.md` to answered with that decision and turns its markers into plain comments.

## Deliverables
- `src/runs/`: `startEventRun`, `runRoute`, `submitInbound`, `retryArtifacts`, `reprocessFiles`, `resendFiles`, each Zod-validated at the boundary, each returning the run. Bulk actions report a per-item problem without failing the others.
- Run completion (CR-031). The store applies every count, so no stage passes deltas. After every flip, when a message finds no lease or its flip fails because the lease was lost, after `sealRun` and after a discard: if the cheap read shows `pending` 0 on a `running` run that is not open, read again with `snapshot`; if that is 0 too, run the completion hook (WP-306b's flush), then `completeRun`, with `error` if any artifact errored. An already completed run counts as success.
- `commitStage` writes all children with one `writeChildGroups` call, and takes the run id of children and next jobs from the leased artifact, not from the job. Runs with several roots (bulk retry, reprocess, resend) start `open` and are sealed once their roots exist.
- Retry: allowed only from `error`; the job restarts at the artifact's failed stage; attempt counter reset per section 8. The artifact moves to the retry's run through `StatusChange.runId`, and an event records the old run id (CR-031).
- Reprocess: walks the file's descendants with `listChildren`, moves `ok` and `error` ones to `superseded`, then starts parse on the file with a new run (an `ok` file restarts as a new artifact pointing at the same blob, because the status table has no `ok -> queued`, CR-031); the new children get ids from the new run so they do not collide with the superseded ones. Chunk artifacts (Q-259) are descendants like any other: they are superseded, and a multi-chunk file fans out again. Retrying a failed chunk artifact re-sends that chunk only, through `chunkJobFor` (WP-302).
- Resend: a new outbound delivery of the same stored bytes (a new child artifact pointing at the same blob, so the old `sent` artifact keeps its history), optionally on another outbound channel, sent through the deliver job.
- Wiring of `localdir` watch, `s3` event and `http-in` to `startEventRun` plus the sink, as functions the worker and API call (the processes themselves are WP-310 and the API).

## Acceptance criteria
- [ ] AC1 An event run for a dropped EDIFACT ORDERS file with a translate route and a `localdir` outbound leg ends with the outbound file written, the file artifact `sent`, the run `ok` and counts `{ pending: 0, ok: n, error: 0 }`, all on the memory adapter set (section 18 minimum "every mode", event).
- [ ] AC2 `submitInbound` receives one uploaded file under a manual run and processes it the same way (section 8 manual).
- [ ] AC3 A document in `error` with `MAPPING_ERROR`, retried after a fixed mapping is published, succeeds at the translate stage without re-parsing (section 8 retry).
- [ ] AC3a A file in `error` with `PARTNER_UNKNOWN`, retried after the partner's identifier is added, is parsed whole and every document in it is processed (Q-266).
- [ ] AC4 Reprocessing a file marks every old descendant `superseded` and creates a new lineage branch whose outputs reflect the current configuration (section 8 reprocess, REQ-ENG-001).
- [ ] AC5 Resending a sent file delivers the same bytes again, to another channel when asked, recorded as a new delivery; the original artifact's history is unchanged (section 8 resend).
- [ ] AC6 Retry of an artifact that is not in `error` is reported per item and changes nothing; illegal moves throw `ILLEGAL_TRANSITION` (REQ-ENG-001).
- [ ] AC7 A single-document file with merge `none` goes from arrival to delivery with at most three queue messages (REQ-ENG-015).
- [ ] AC8 Run counts stay correct with 200 documents completing in parallel across shards, and the run completes exactly once (REQ-TRK-003).
- [ ] AC8a A crash after every commit step, after the flip, and between the completion hook and `completeRun`, then a redelivery, ends with the counts of an uninterrupted run and one completion. A run with several roots does not complete before it is sealed (CR-031).
- [ ] AC9 Each run function returns the run before the work finishes (REQ-API-009).

## Test plan
- Flow tests in `packages/engine/test/runs/` on the memory adapter set with fixtures from `packages/test-fixtures` and the section 10 example mapping; a message-counting queue wrapper for AC7.

## Out of scope
- Scheduled runs, poll fan-out and the `ingest` queue handler (WP-309b). Merge flush on run completion (WP-306b hooks in).
- GraphQL resolvers (WP-504). The local processes (WP-310).

## Size
About 1,400 lines with tests.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
