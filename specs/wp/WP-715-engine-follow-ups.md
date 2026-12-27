# WP-715: Engine follow-ups: flush size cap from the environment, acknowledgement grammar record, shared grammar helper, runbook note
Phase: P7 · Packages: packages/engine (`registry.ts`, `acks/generate.ts`, `acks/restart.ts`, `flush/stage.ts`, `parse/restart.ts`), apps/worker (`worker.ts`, `aws.ts`, `local/start.ts`: flush stage options), apps/api (`wiring.ts`, `inbound-lambda.ts`: the file cap on http-in), packages/channels (`http-in/handler.ts`: the file cap as the body is read), docs/runbooks (one note) · Depends on: WP-306f, WP-324, WP-308, WP-605
Requirements: NFR-06; REQ-ENG-005; section 8 stage 4 and "Idempotency and leases"; CR-040; P7 backlog (`specs/backlog/P7.md`), entries of 2026-12-25: #297 (WP-306f) "apps/worker registers `flushStage` with the 50 MB default"; #297 (WP-306f) "a runbook note on the control-number gap a FILE_TOO_LARGE merged file leaves"; #302 (WP-324) "an ack grammar record at `translated`"; #302 (WP-324) "share one memberGrammar/documentGrammar helper"

## Goal
Four small engine follow-ups. The worker builds its flush stage with
`createFlushStage({ maxFileBytes: maxFileBytesFrom(env) })`, so `SPUR_MAX_FILE_BYTES` caps merged files as
it caps received ones. Generated acknowledgements write their grammar record into the chunk object at
`translated`, like translated outputs, so a restart reads it instead of looking the grammar up again.
One helper replaces `memberGrammar` (`flush/stage.ts:414`) and `documentGrammar` (`parse/restart.ts:226`).
A runbook note explains the control-number gap a `FILE_TOO_LARGE` merged file leaves.

## Inputs
- `packages/engine/src/registry.ts:5,21`, `flush/stage.ts:73,414`, `parse/restart.ts:226`, `acks/generate.ts:382`, `acks/restart.ts:39,47`; `apps/worker/src/worker.ts:47`; `packages/engine/src/receive/limits.ts`.
- WP-605's `docs/runbooks/` layout.

## Deliverables
1. `createEngineHandlers` accepts flush stage options, and every worker entry (local, Lambda container, `aws`) passes `maxFileBytesFrom(env)`.
2. `cdx.appendGrammar` for generated acknowledgements; the ack restart path reads it, with a fallback to the lookup for chunk objects written before this change.
3. One exported helper used by flush and parse restart.
4. `docs/runbooks/control-number-gaps.md` (or a section of the nearest runbook): why a merged file that fails with `FILE_TOO_LARGE` consumes control numbers, how to recognise the gap, and that partners should not treat it as loss.
5. Added by the spec owner on 2026-12-26 (WP-608, Q-843 point 2): `SPUR_MAX_FILE_BYTES` is configurable on every entry that accepts files. The workers already read it (WP-709); the API's `http-in` receive, on the local mount and the `inbound-http` Lambda, reads it with the same parser (`maxFileBytesFrom`). The API front door's 4 MiB body cap (Q-693, #354) and the file cap stay consistent, and the order in which they apply is documented.

## Acceptance criteria
- [ ] AC1 With `SPUR_MAX_FILE_BYTES` set below the default, a merged file over it fails with `FILE_TOO_LARGE` in the local worker and in the Lambda container (NFR-06, backlog #297).
- [ ] AC2 A generated 997 restarted after a crash at `translated` reads its grammar record from the chunk object; an older chunk object without the record still restarts (REQ-ENG-005, backlog #302).
- [ ] AC3 Flush and parse restart use the same helper and their existing tests pass unchanged (backlog #302).
- [ ] AC4 The runbook note exists and the runbook test finds it linked from the runbook index (backlog #297).
- [ ] AC5 With `SPUR_MAX_FILE_BYTES` set, an `http-in` file just under it is accepted with 202 and one just over is refused with 413 `FILE_TOO_LARGE` and no job, on the local API and the `inbound-http` Lambda; under `aws` the 4 MiB cap still applies first (NFR-06, Q-843 point 2).

## Test plan
Engine unit tests; apps/worker wiring tests; apps/api http-in tests; the runbook test.

## Out of scope
Changing the merge batch caps of CR-040. Any change to counter allocation.

## Size
About 300 to 600 changed lines with tests.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
