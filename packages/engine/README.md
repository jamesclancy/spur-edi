# @spur/engine

The pipeline engine (spec section 8). Today it holds the job framework every stage runs in, the
chunk planner, the receive stage, the parse step of the process job, the chunk object format, the deliver stage and the
translation rule resolver. It uses ports and the channel registry of `@spur/channels`: no AWS SDK
(REQ-ARC-001).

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

The lease is per artifact. Do not send two jobs for the same artifact and stage: the second is
dropped. So each chunk of a file has an artifact of its own (Q-259).

## Commit order

`commitStage` follows REQ-ENG-005 as amended by Q-257:

1. payload objects;
2. child items and links, then the `error` of children listed in `childErrors`;
3. side effects, one transaction per document;
4. next jobs, in batches of at most 10;
5. the artifact's flip, conditional on the version the lease returned;
6. events.

A crash before the flip leaves the artifact `processing`. Once the lease expires, the stuck-lease
sweep (WP-311) sends the job again and the re-run repeats each step without effect.

A payload key that names an artifact of the commit and already exists counts as written: the stored
object stays, and so do children that exist. The framework does not compare them with the new ones.
**So a body must give the same bytes and offsets on every run**, whether the first run crashed or
failed with a retryable error. If a run dies between steps 1 and 2 and the next one lays its object
out differently, the new children point into the old object. Take times from the artifact
(`createdAt`), not from the clock, when they end up in a payload.

**Do not put a counter value in a payload or a child item yet (Q-261, open).** A body cannot keep the
rule above with counters: if another artifact moves the counter first, step 3 fails with `CONFLICT`
after the object is stored, and the retry computes a new number. The old object stays, the new
number is allocated, and the artifact ends `ok` with the two disagreeing.

## Retries

| Failure | Result |
| --- | --- |
| Retryable `SpurError`, or any other error (`INTERNAL`), before the fourth receive | Lease released, message fails, the queue delivers it again |
| The same on the fourth receive (`ATTEMPT_LIMIT`) | Artifact `error` with the code, and an `error` event |
| Non-retryable `SpurError` | Artifact `error` at once |
| The artifact's version moved (another run took an expired lease) | Acknowledged; the other run owns it |
| The failure itself cannot be recorded | Message fails, artifact stays `processing` for the sweep |

The limit is below the queues' `maxReceiveCount` of 5, so the artifact is marked before a DLQ move.

A body can also return `{ requeue: { delaySeconds, attempt, events } }` instead of an outcome. The
framework records the events, sends the artifact's own job again with the delay, then puts the
artifact back to `queued`. Deliver uses it for its backoff.

## Receive

`createReceiveSink(deps)` implements the `ReceiveSink` every channel calls (Q-051). In order:

1. reads the file up to the size cap (`maxFileBytesFrom(env)`, `SPUR_MAX_FILE_BYTES`, default 50 MB).
   A larger file fails with `FILE_TOO_LARGE` and stores nothing;
2. stores the bytes under `in/`, then creates the `file` artifact;
3. records inbound-seen and, if `channel.archive` is on, copies the bytes under `archive/`;
4. applies the channel's `duplicatePolicy` to a duplicate: `skip` ends in `discarded`, `error` in
   `error` with `DUPLICATE_FILE`, and `allow` goes on;
5. sends one process job, or creates one child `file` artifact per chunk and sends a job for each.

`receive` resolves after the last step. An error means the remote file must stay where it is.

- **Re-runs.** Without a caller's artifact id, the id is a UUIDv5 of the run, the channel and the
  remote id. The same run may therefore receive a file again, and goes on where it stopped. If the
  remote file has changed since, the receive fails with `CONFLICT`. So does a repeat of an id the
  caller chose. A re-run on a later day than the crash leaves one unused object under the older date.
- **Chunks.** A process job for the root of a file over the chunk limits makes the same children and
  jobs, and never parses the file whole. `chunkJobFor(artifact)` rebuilds the job of a chunk artifact.
  A broken envelope in a cut file fails every chunk, and the root file stays `ok`.
- **Lost jobs (Q-269, open).** A sink that dies just before it sends the job of a small file leaves
  the file `queued`. The next duplicate of that file sends the job again.

## Deliver

`deliverStage` sends a file at `enveloped` through its channel and moves it to `sent`. The worker
passes the registered channel types as `EngineDeps.channels`.

- **Name.** Rendered from the channel's template, with dates from the artifact's `createdAt`. Each
  retry event carries the name, so a template changed between retries has no effect. Without a
  template the name is the artifact id (Q-267, open).
- **Backoff.** A retryable send error is recorded as a `warn` event with `failures`, `filename` and
  `retryAt`. The job is sent again after 1, 5, 15, 60 and 240 minutes, in steps of at most 900
  seconds. A failure after the fifth retry, or a non-retryable error, ends in `error`. Errors before
  the send, such as a failed blob read, follow the table above.
- **Receipt.** An `info` event with code `SENT`.
- **Acknowledgement.** `ackState` and `ackDueAt` are set when the partner always acknowledges the
  file's editype (Q-263, open).
- **AS2.** The bytes are copied to a key that ends in the rendered name. Wrap the transport given to
  `registerAs2Channel` in `withAs2ObjectNames`, or the partner sees the artifact id. MDN events for
  the copy are not matched yet (Q-264, open).

## Known re-run gaps (Q-257, Q-261)

- **Counter values in stored output (Q-261).** A retry after a moved counter keeps the object and
  children with the old number, without an error. It needs only two artifacts using one counter, not
  a crash. See "Commit order".
- **Run counts.** `addRunCounts` is a plain add. Counting before the flip can count twice; counting
  after it can lose a count.
- **State writes.** A re-run after step 3 runs the body against the new state and applies its state
  writes again. So does a retry when a later document's side effects failed. Allocations that did
  commit are safe: a re-run that reads them back gets the same numbers.
- **Configuration.** A re-run loads the current snapshot. If a grammar changed after a crash between
  steps 1 and 2, the trees can differ from the stored object, and the new children then point into
  the old one.
- **Events.** The framework appends an outcome's events after the flip, so they never repeat, but a
  crash or a failed append at that point loses them. The artifact keeps its status and error. Events
  a body appends itself can repeat.

## Chunks

`planChunks(bytes, editype)` returns ranges of at most 500 documents and 4 MiB (REQ-ENG-008, Q-218).
A file within both limits is one chunk covering the file. Otherwise a chunk spans whole documents
only, and envelope segments outside them belong to no chunk. A document over 4 MiB is a chunk alone.

## Translation rules

Both functions are pure and follow the section 12 scoring table (REQ-PRT-010).

- `resolveTranslation(input, config)` returns the winning rule with its score and every scored
  candidate, best first. A miss is a result with `errorCode: 'NO_TRANSLATION'`, not an exception. If
  two rules still tie, the result is `errorCode: 'AMBIGUOUS_TRANSLATION'` and no rule fires (Q-262).
- `findAmbiguousRules(rules, groups)` returns each pair of rules that can tie, with an example
  sender and receiver. Pass every active rule and group as they will be after the save. Adding a
  partner to a group can also create a tie, so check group membership changes too.

Invalid input, including a rule on a group that is not given, throws `CONFIG_INVALID`.

## The process job

`createProcessStage(steps)` serves stage `received` on the `process` queue. It finds the inbound leg
of the file's channel, takes the editype from the leg or `sniffEditype`, checks the envelope of the
whole file, and then parses one document at a time, so only one tree is live (Q-218). A document cut
from an interchange is read behind the interchange's own UNA and UNB, or ISA, because these give the
separators, charset and decimal mark. A file splits by the rule the mapping test bench uses (Q-249,
`splitsAtDocumentStart` in edi-core).

- A chunk job names the chunk's artifact (Q-259). Envelope, bytes and object key come from its
  parent, the file. The documents are children of the chunk artifact.
- The envelope check tokenizes an outline of the file: each complete document is replaced by an empty
  one. So the node cap and the codecs' limit of 1,000 issues cannot hide an envelope problem, and
  errors inside documents cannot fail the file.
- A broken envelope, an unknown partner and missing configuration fail the file, which then has no
  documents. Any other error fails its document alone (Q-266, open). Positions in a document's
  error count from the start of the document.
- Error details over 4 KB are records in `<chunkNo>.issues-<hash>.cdx`; `details.ref` points there.

A `DocumentStep` runs once per good document in the same pass. It may append output records to
`context.cdx`. The function it returns gets the final record references and gives what to commit.
Without steps, documents stay `queued` at stage `parsed`.

## Chunk objects

`t/<tenant>/proc/<yyyy>/<mm>/<dd>/<fileArtifactId>/<chunkNo>.cdx` holds the trees and outputs of one
job (REQ-BLOB-004, REQ-BLOB-005). The date is the day the file artifact was created. `CdxWriter`
builds an object, `readCdxRecord` reads one record with one ranged GET, and `readCdxIndex` reads the
index. Integers are big-endian.

| Bytes | Content |
| --- | --- |
| 3 | `CDX` |
| 1 | Format version, now 1. Another layout takes another version |
| 4 | Number of records |
| 25 per record | Kind (1 byte: 0 `tree`, 1 `output`, 2 `issues`), artifact id (16), offset from the start of the object (4), length (4) |
| rest | The records in index order, each a zstd frame with a checksum, holding UTF-8 JSON |

An object has at most 500 records (Q-265, open) and 16,000,000 bytes, index included. The writer
refuses more with `FILE_TOO_LARGE`.

## Logs and metrics

`ctx.log` adds `tenantId`, `runId`, `artifactId`, `stage` and `traceId` to every line. Never pass it
payload content. `ctx.metrics.emit` writes CloudWatch embedded metric lines in namespace `Spur`.
