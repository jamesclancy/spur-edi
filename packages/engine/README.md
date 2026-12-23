# @spur/engine

The pipeline engine (spec section 8). Today it holds the job framework every stage runs in and the
chunk planner. It depends on ports only: no AWS SDK (REQ-ARC-001).

## A stage

A stage is a `StageDefinition`: a queue, the stage its artifact is at when the job arrives, and a
body. The body reads through `ctx.adapters` and returns a `StageOutcome`. It writes nothing itself.

```ts
export const parseStage: StageDefinition = {
  queue: 'process',
  stage: 'received',
  async run(ctx) {
    const id = ctx.childId('parsed', 0);
    return {
      payloads: [{ key, body, meta: { artifactId: ctx.artifact.id, contentType } }],
      children: [{ artifacts: [{ id, kind: 'document', direction: 'in', stage: 'parsed', runId }] }],
      jobs: [{ queue: 'process', artifactId: id, stage: 'parsed' }],
    };
  },
};
```

To add a stage, put its definition in `STAGE_DEFINITIONS` (`src/registry.ts`). `createEngineHandlers`
gives one `JobHandler` per queue, so `apps/worker` does not change. Several stages may share a
queue; the job's `stage` picks one. Jobs nobody serves fail and end in the DLQ.

For each message the handler:

1. validates the job; an invalid one is logged without its content and dropped;
2. takes a five-minute lease; no lease means a duplicate delivery, which is acknowledged;
3. loads the tenant's config snapshot and runs the body;
4. commits the outcome, or applies the retry rules;
5. returns the ids of the failed messages.

The lease is per artifact. Do not send two jobs for the same artifact and stage, chunk jobs
included: the second is dropped (Q-259, open).

## Commit order

`commitStage` follows REQ-ENG-005 as amended by Q-257:

1. payload objects;
2. child items and links;
3. side effects, one transaction per document;
4. next jobs, in batches of at most 10;
5. the artifact's flip, conditional on the version the lease returned;
6. events.

A crash before the flip leaves the artifact `processing`. Once the lease expires, the stuck-lease
sweep (WP-311) sends the job again and the re-run repeats each step without effect.

A payload key that names an artifact of the commit and already exists counts as written: the stored
object stays. **So a body must give the same bytes and offsets on every run.** If a run dies between
steps 1 and 2 and the next one lays its object out differently, the new children point into the old
object. Take times from the artifact (`createdAt`), not from the clock, when they end up in a payload.

## Retries

| Failure | Result |
| --- | --- |
| Retryable `SpurError`, or any other error (`INTERNAL`), before the fourth receive | Lease released, message fails, the queue delivers it again |
| The same on the fourth receive (`ATTEMPT_LIMIT`) | Artifact `error` with the code, and an `error` event |
| Non-retryable `SpurError` | Artifact `error` at once |
| The artifact's version moved (another run took an expired lease) | Acknowledged; the other run owns it |
| The failure itself cannot be recorded | Message fails, artifact stays `processing` for the sweep |

The limit is below the queues' `maxReceiveCount` of 5, so the artifact is marked before a DLQ move.

## Known re-run gaps (Q-257)

- **Run counts.** `addRunCounts` is a plain add. Counting before the flip can count twice; counting
  after it can lose a count.
- **State writes.** A re-run after step 3 runs the body against the new state and applies its state
  writes again. Counter allocations do not have this problem.
- **Events.** The framework appends an outcome's events after the flip, so they never repeat, but a
  crash or a failed append at that point loses them. The artifact keeps its status and error. Events
  a body appends itself can repeat.

## Chunks

`planChunks(bytes, editype)` returns ranges of at most 500 documents and 4 MiB (REQ-ENG-008, Q-218).
A file within both limits is one chunk covering the file. Otherwise a chunk spans whole documents
only, and envelope segments outside them belong to no chunk. A document over 4 MiB is a chunk alone.

## Logs and metrics

`ctx.log` adds `tenantId`, `runId`, `artifactId`, `stage` and `traceId` to every line. Never pass it
payload content. `ctx.metrics.emit` writes CloudWatch embedded metric lines in namespace `Spur`.
