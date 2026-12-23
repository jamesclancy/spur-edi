# WP-301b: Worker app and Lambda entry points per job queue
Phase: P3 · Packages: apps/worker (new) · Depends on: WP-301
Requirements: REQ-ARC-002, REQ-ARC-005, REQ-ENG-009, REQ-CON-003; section 4 "Logical components" (engine workers), "AWS topology" (one Lambda per job queue, batch size 10 with partial batch responses), "Local topology"; section 6 `apps/worker`

## Goal
`apps/worker` exists. It builds the adapter set from `SPUR_RUNTIME` (REQ-ARC-002) and registers one handler per job queue (`ingest`, `process`, `flush`, `deliver`). Each queue has a thin Lambda entry that turns an SQS event into `ReceivedJob[]`, calls the same handler the local process will call, and returns the partial batch response (`batchItemFailures`). No Lambda emulator is needed: the same functions run locally (REQ-ARC-005). Stage handlers register as their work packages land; a queue with no handler yet fails its messages with `INTERNAL` so nothing is lost.

## Inputs
- WP-301: `defineStageHandler`, `JobHandler` wiring, logger and metrics helpers.
- `@spur/adapters-local` `createAdapters` (memory today; `local` once WP-313 lands); `@spur/ports` `AdapterSet`, `QueueName`, `ReceivedJob`.
- Section 4 AWS topology: Lambda names `job-ingest`, `job-process`, `job-flush`, `job-deliver`.

## Deliverables
- `apps/worker/` (new, `@spur/worker`, MIT, ESM, private).
- `createWorker(adapters, options)`: returns `Record<QueueName, JobHandler>` from the engine's handler registry (`createEngineHandlers(deps)` from WP-301), so stages that land later register inside `packages/engine` and need no change in `apps/worker`.
- `src/lambda/<queue>.ts` for each queue: parses the SQS event with Zod (record `messageId`, `body` JSON, `attributes.ApproximateReceiveCount`), builds `ReceivedJob[]`, calls the handler, and returns `{ batchItemFailures: [{ itemIdentifier }] }`. No AWS SDK import; the event shape is validated, not imported from a types package.
- The adapter set is built once per Lambda container and reused across invocations.

## Acceptance criteria
- [ ] AC1 An SQS event with 10 records where two handlers fail returns exactly those two ids in `batchItemFailures` (REQ-ENG-009).
- [ ] AC2 A malformed SQS record (body not JSON, missing receive count) is reported as a failed item and logged without its body (REQ-CON-003).
- [ ] AC3 The Lambda entry and a direct call of `createWorker(...)[queue]` with the same jobs give the same result (REQ-ARC-005).
- [ ] AC4 `SPUR_RUNTIME=memory` builds a working worker; an unknown value fails at start with `CONFIG_INVALID` (REQ-ARC-002).
- [ ] AC5 A queue whose stage handler is not registered fails its messages with `INTERNAL` and logs the queue name.
- [ ] AC6 `apps/worker` imports no AWS SDK package (lint boundary test).

## Test plan
- Unit tests in `apps/worker/test/` with recorded SQS event JSON written for these tests and the memory adapter set.

## Out of scope
- `local.ts`, the scheduler and `pnpm dev` (WP-310). CDK wiring of the Lambdas and queues (WP-602).
- Stage handlers themselves.

## Size
About 500 lines with tests.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
