# CR-044: A `large` job queue for the Fargate path for large files

Raised by: Planner (P7), from section 18 ("a Fargate path for large files"), section 4 ("A Fargate path for large files is v1.1") and ADR-007 · Date: 2026-12-26 · Status: approved
Frozen contracts: `packages/ports/src/queue.ts` (`QueueName` adds `large`). `apps/api/schema.graphql`, `packages/db/schema`, `packages/grammar/schema`, `packages/mapping-sdk/index.d.ts` and `packages/tracking/src/keys.ts` do not change.
Blocks: WP-709 (large-file path in the engine and worker) and WP-709b (its infrastructure).
Spec refs: section 4 "AWS topology" (size cap, functions, DLQs), "Local topology"; section 8 stage 1, physical jobs, REQ-ENG-002, REQ-ENG-003, REQ-ENG-008, REQ-ENG-009; section 16 NFR-06; section 2 "Serverless by default"; section 20 D-04 and the "Lambda limits for very large files" risk; ADR-007; CR-040 (merge batch `maxBytes`)

## Problem
In v1 a file above the size cap (`SPUR_MAX_FILE_BYTES`, default 50 MB, NFR-06) fails with
`FILE_TOO_LARGE`. Section 4 promises "a Fargate path for large files" in v1.1 but does not say which
work moves to Fargate, how a file gets there, or what the new cap is.

Chunking (REQ-ENG-008) already splits a big EDI, CSV or JSON-array file into chunk jobs of at most 4
MiB and 500 documents, and those fit Lambda. What does not fit is the work before the split and the
files that cannot be split:

1. the envelope scan and chunk planning of the whole file, which reads all of it into memory;
2. a single document larger than Lambda can parse within its memory and 15 minutes (one large XML or
   JSON object);
3. passthrough delivery of a large file.

Any way of sending a job to Fargate needs a queue the engine can name, and `QueueName` is a frozen
union of the four v1 queues.

## Proposed changes

### 1. `packages/ports/src/queue.ts`
```ts
export type QueueName = 'ingest' | 'process' | 'flush' | 'deliver' | 'large';
```
`isQueueName` accepts it. A `large` job has the shape of a `process` or `deliver` job (REQ-ENG-002)
and carries its stage, so one handler serves both.

### 2. Section 4 and section 8 text (spec owner's files)
> Files above the Lambda cap (`SPUR_MAX_FILE_BYTES`, default 50 MB) and up to the large-file cap
> (`SPUR_LARGE_FILE_MAX_BYTES`, default 2 GiB) are stored as usual by the ingest job, which sends their
> process job to the `large` queue instead of `process`. An EventBridge Pipe starts one ECS Fargate
> task per `large` message; the task runs the same process handler, writes chunk jobs to the `process`
> queue as usual, and exits. A deliver job for a file above the Lambda cap also goes to `large`. Files
> above the large-file cap fail with `FILE_TOO_LARGE`. Nothing runs while no large file waits (section 2).
> Locally the worker process consumes `large` with the same handler.

### 3. Not frozen
- `apps/worker` gains a task entry that takes one job from the task's environment, runs it, and exits
  with 0, or non-zero so the Pipe's retry and the queue's DLQ (`maxReceiveCount` 5) apply.
- `infra/cdk` gains the `large` queue and DLQ, the Pipe, an arm64 Fargate task definition from the
  worker image in the channel subnets (so deliveries leave through the NAT Elastic IPs), and roles.
- Merged outbound files stay bounded by CR-040's `maxBytes` (40 MB); the `large` path does not raise it.

## Options
- **A. A `large` queue and a Pipe that runs one Fargate task per message (recommended).** As above.
  Scale to zero, same handlers (ADR-007), one frozen-union change.
- **B. A Fargate service polling the `large` queue.** Faster start (no task launch per file), but always
  on, against section 2.
- **C. No new queue: the ingest Lambda calls ECS `RunTask` itself.** No change to `QueueName`, but the
  engine needs a new port to launch tasks (a frozen `packages/ports` change anyway), and retries and
  DLQs would have to be rebuilt by hand.
- **D. Raise Lambda limits only (10 GB memory, 10 GB ephemeral storage).** No Fargate, smallest change,
  but still bounded by 15 minutes and memory; it does not deliver the v1.1 promise.

## Recommendation
Option A.

## Frozen contracts

| Contract | Change |
| --- | --- |
| `packages/ports/src/queue.ts` | `QueueName` adds `large` |
| Others | None |

## Compatibility
- `JobConsumer.start(handlers: Record<QueueName, JobHandler>)` now needs a `large` handler; the local
  consumer and the memory adapter register it, and the queue contract suite covers it.
- ElasticMQ gains the queue in the compose config.
- A file between the two caps that failed with `FILE_TOO_LARGE` before the change can be reprocessed.

## Open points for the spec owner
1. **Option A, B, C or D.** Suggested: A.
2. **Large-file cap.** Suggested: 2 GiB, configurable per environment.
3. **Which jobs go to `large`.** Suggested: the process job of a file above the Lambda cap, and the deliver
   job of a file above the Lambda cap; chunk jobs never.
4. **Task size.** Suggested: 2 vCPU and 8 GiB memory with 50 GiB ephemeral storage, configurable per
   environment.
5. **Latency.** A Fargate task takes tens of seconds to start; NFR-03 covers files up to 1 MB, so it
   is unaffected. Suggested: no new latency target for large files.

## Decision
Approved by the spec owner (Clancy) on 2026-12-26. Option A: a `large` queue and an EventBridge Pipe that runs one Fargate task per message.
