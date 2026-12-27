# WP-608e: A receive killed before its inbound-seen record is processed once
Phase: P6 · Packages: packages/engine (process stage), apps/worker (integration tests only, `test/chaos/`) · Depends on: WP-608b
Requirements: NFR-09, REQ-CH-003, Q-862; CR-035 (the queued safety net), Q-269 (`resendQueued`)

## Goal
A file whose receive was killed after it created the inbound file artifact and before it recorded
the file as seen is processed exactly once, whatever later sends its process job (the queued safety
net, `resendQueued`). The process job of a received file checks the seen record itself before it
parses or cuts the file into chunks: it records the file as seen when no record exists (first writer
wins) and refuses the file as `DUPLICATE_FILE` under the channel's duplicate policy when the record
names another file. The brief asked to remove the kill-round serialisation that WP-608b added
to the chaos suite to avoid this bug, if the suite then passed; it was flaky without it (Q-874), so
it stays. Decided by the spec owner on 2026-12-26 (Q-862); blocks G6.

## Inputs
- Q-862 (the finding and the repro), WP-608b's chaos suite (`apps/worker/test/chaos/`).
- The receive sink (`packages/engine/src/receive/sink.ts`: `recordInboundSeen`, `resendQueued`,
  `refuse`), the queued safety net (`packages/engine/src/housekeeping/queued.ts`), the process stage
  (`packages/engine/src/parse/stage.ts`, `runProcess`).
- `TrackingStore.getInboundSeen` and `recordInboundSeen` (frozen port, unchanged).

## Deliverables
1. `packages/engine/src/parse/duplicates.ts`: `refuseDuplicate`, called by `runProcess` for a root
   file job (no chunk) before the fan-out. Reads the seen record (one read on the normal path, no
   write, so the REQ-TRK-002 write budget is unchanged); records it when missing; refuses a file
   whose record names another artifact: `error` with `DUPLICATE_FILE` and `firstArtifactId` under
   policy `error`, `discarded` with a `DUPLICATE_FILE` event under `skip`, processed under `allow`.
   Operator retries and reprocesses are checked too, with the file as first received as "this
   file"; a record written after that file's window does not refuse it (Q-873).
2. Engine memory-world regression tests, `packages/engine/test/runs/receive-kill.test.ts`.
3. `apps/worker/test/chaos/`: the report names roots a killed receive was creating (`root-intent`);
   the kill-round wait stays, marked `SPEC-Q-874`.

## Acceptance criteria
- [ ] AC1 A file processed to `ok`, then received again with `recordInboundSeen` failing once (the
  kill), then the clock moved past the queued age limit, the queued sweep run and the queues
  drained: exactly one outbound file, and the re-receipt ends `error` `DUPLICATE_FILE` with
  `firstArtifactId` of the first file; `discarded` under policy `skip`, processed under `allow`;
  a file of several chunks is refused before its fan-out (NFR-09, REQ-CH-003, Q-862).
- [ ] AC2 A killed first receipt (no earlier `ok`) is processed exactly once, whether the safety net
  runs before or after the next receipt of the same file; the other receipt is refused (NFR-09).
- [ ] AC3 A first file whose job `resendQueued` sends again (Q-269) is processed once and its
  duplicate refused: the process-stage check does not refuse the file its own seen record names.
- [ ] AC4 With the whole `refuseDuplicate` call removed, the AC1 `error`, `skip` and chunk tests and
  both AC2 tests fail; the AC6 tests fail on the first version of the check, which exempted retries
  and reprocesses. With only the refusal disabled (the seen record still written), the AC1 `error`,
  `skip` and chunk tests, AC2 "received again before the net" and both AC6 tests fail.
- [ ] AC5 The chaos kill suite passes without the kill-round serialisation (WP-608b AC2), or, if it
  is flaky without it, the serialisation stays and a question records why (Q-874).
- [ ] AC6 A killed re-receipt whose process job fails before the check (CONFIG_INVALID, route
  removed), once the route is back, is refused as `DUPLICATE_FILE` by an operator retry and by a
  reprocess: one outbound file (NFR-09, Q-873).
- [ ] AC7 A retry, and a reprocess, of a checked file whose seen record expired and now names a
  later receipt are processed; so is a reprocess of the file its record names (REQ-CH-003, Q-873).

## Test plan
Unit tests on the memory adapters (AC1 to AC4); the chaos integration suite once (AC5). The write
budget tests of REQ-TRK-002 must pass unchanged.

## Out of scope
Contract changes (ports, tracking keys, db schema); a new error code; changes to the receive sink's
order of writes.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
