# @spur/engine

The pipeline engine (spec section 8). Today it holds the job framework every stage runs in, the
chunk planner, the receive stage, the parse, translate and envelope steps of the process job, the chunk object
format, the deliver stage, the run functions and the translation rule resolver. It uses ports and the channel registry of
`@spur/channels`: no AWS SDK (REQ-ARC-001).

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
5. completes the run if nothing of it is left (see "Runs");
6. returns the ids of the failed messages.

The lease is per artifact. Do not send two jobs for the same artifact and stage: the second is
dropped. So each chunk of a file has an artifact of its own (Q-259).

## Commit order

`commitStage` follows REQ-ENG-005 as amended by Q-257 and Q-261:

1. side effects, one transaction per document;
2. payload objects;
3. child items and links, then the `error` or `discarded` of children listed in `childResults`;
4. merge members (`merges`, see "Merge batches");
5. next jobs, in batches of at most 10;
6. the artifact's flip, conditional on the version the lease returned;
7. events.

A crash before the flip leaves the artifact `processing`. Once the lease expires, the stuck-lease
sweep (WP-311) sends the job again and the re-run repeats each step without effect.

A payload key that names an artifact of the commit and already exists is read back and compared by
SHA-256 (Q-272). Equal bytes count as written: the stored object stays, and so do children that
exist. Other bytes fail the job with `PAYLOAD_MISMATCH`, which is not retryable, so the artifact is
`error` on that receive and no child of the re-run is written; side effects the run already
committed stay. **So a body must give the same bytes and offsets on every run**, whether the first
run crashed or failed with a retryable error. Take times from the artifact (`createdAt`), not from
the clock, when they end up in a payload.

Counter values may go into payloads and child items. If another artifact moves the counter first, step
1 fails with `CONFLICT` before anything is stored, and the re-send (see "Retries") computes a new number. After a crash
the re-run reads its own allocations back and computes the same number. A job that fails for good after
step 1 has used up its numbers, so a sequence can have gaps (Q-261).

## Retries

| Failure | Result |
| --- | --- |
| Retryable `SpurError`, or any other error (`INTERNAL`), before the fourth receive | Lease released, message fails, the queue delivers it again |
| The same on the fourth receive (`ATTEMPT_LIMIT`) | Artifact `error` with the code, and an `error` event |
| Non-retryable `SpurError` | Artifact `error` at once |
| `CONFLICT` of a side-effect commit that holds a counter call, while the job's `attempt` is below 20 | Job sent again with `attempt + 1` after 1 to 10 seconds; no receive or `Errors` metric is used up |
| The artifact's version moved (another run took an expired lease) | Acknowledged; the other run owns it |
| The failure itself cannot be recorded | Message fails, artifact stays `processing` for the sweep |

The limit is below the queues' `maxReceiveCount` of 5, so the artifact is marked before a DLQ move.

Chunk jobs of one file that share a counter collide in step 1. The loser is sent again on the same
queue, with the same stage and chunk, logging `stage.counter_conflict_resent` with `attempt` and
`delaySeconds` (Q-273, Q-303). The delay is `counterConflictDelay(artifactId, attempt)`: whole seconds
from a hash, so the chunks spread and a run can be repeated. From `attempt` 20
(`COUNTER_CONFLICT_RESENDS`) such a conflict is an ordinary retryable error. A `CONFLICT` of a commit
with state writes only, or of any later step, always uses up a receive.

A body can also return `{ requeue: { delaySeconds, attempt, events } }` instead of an outcome. The
framework records the events, sends the artifact's own job again with the delay, then puts the
artifact back to `queued`. Deliver uses it for its backoff.

## Receive

`createReceiveSink(deps)` implements the `ReceiveSink` every channel calls (Q-051). In order:

1. reads the file up to the size cap (`maxFileBytesFrom(env)`, `SPUR_MAX_FILE_BYTES`, default 50 MB).
   A larger file fails with `FILE_TOO_LARGE` and stores nothing;
2. stores the bytes under `in/`, then creates the `file` artifact;
3. records inbound-seen and, if `channel.archive` is on, copies the bytes to
   `archive/<channelId>/<yyyy>/<mm>/<filename>`. A later file of the same name in the same month
   with other bytes goes to `<filename>.<artifactId>` beside it; the same bytes are not copied
   twice (section 7);
4. applies the channel's `duplicatePolicy` to a duplicate (the same name and bytes on the channel
   within `duplicateWindowDays`): `skip` ends in `discarded`, `error` in `error` with
   `DUPLICATE_FILE`, and `allow` goes on. Every inbound type has both settings, `http-in`
   included (Q-269);
5. sends one process job, or creates one child `file` artifact per chunk and sends a job for each.

`receive` resolves after the last step. An error means the remote file must stay where it is.

- **One file cap (NFR-06, WP-715).** Every worker entry and the API read `SPUR_MAX_FILE_BYTES` with
  `maxFileBytesFrom(env)`. The worker passes it as `maxFileBytes` in the engine deps, which cap the
  receive sink and, through `createEngineHandlers`, the flush stage (`createFlushStage`), so a merged
  file over it ends in `FILE_TOO_LARGE` too. On `http-in` the caps apply in this order: under `aws`
  the `inbound-http` entry's 4 MiB (Q-693, or the file cap if lower) before the body is read; then,
  as the body is read, the smaller of the channel's `maxBodyBytes` and the file cap. Each answers
  413 `FILE_TOO_LARGE`, so the sink never sees a body it would refuse. The API takes no large-file
  path: an `http-in` file over the file cap is refused, not sent to `large` (Q-875).

- **Re-runs.** Without a caller's artifact id, the id is a UUIDv5 of the run, the channel and the
  remote id. The same run may therefore receive a file again, and goes on where it stopped. If the
  remote file has changed since, the receive fails with `CONFLICT`. So does a repeat of an id the
  caller chose. A re-run on a later day than the crash leaves one unused object under the older date.
- **Chunks.** A process job for the root of a file over the chunk limits makes the same children and
  jobs, and never parses the file whole. `chunkJobFor(artifact)` rebuilds the job of a chunk artifact.
  A broken envelope in a cut file fails every chunk, and the root file stays `ok`.
- **Lost jobs (Q-269, open).** A sink that dies just before it sends the job of a small file leaves
  the file `queued`. The next duplicate of that file sends the job again.

## Runs

`createRunFunctions(deps)` starts work (section 8 "Run modes"). Each function returns its run while the
work is still queued (REQ-API-009). `actor` names who asked and goes into events or the log.

| Function | Starts |
| --- | --- |
| `startEventRun` | The run of one pushed file. `eventSink` calls it and then receives the file |
| `submitInbound` | A manual run that receives one uploaded file |
| `runRoute` | Nothing yet: fails with `CONFIG_INVALID` until WP-309b adds polls |
| `retryArtifacts` | Each `error` artifact again, at its failed stage |
| `reprocessFiles` | Each received file again, as a new file artifact on the same bytes |
| `resendFiles` | A new delivery of each sent file, optionally on another channel |

- **Sources.** `watchFolder` (`localdir`), `receiveInboxObject` (`s3` inbox) and `httpInHandler` are
  ready to use. Give `eventSink` to any other source, such as `as2` and `ses-in`. A completed run takes
  no more files (CR-031), so what a failed receive does to its run depends on who chose the run id:
  - `eventSink`, and `receiveInboxObject` with a `runId`: the run stays `running`. Repeat the receive
    with the same id. If nobody does, the run stays `running`.
  - `watchFolder`, `httpInHandler`, `submitInbound`, and `receiveInboxObject` without a `runId`: every
    attempt has a new id, so a receive that fails before it has an artifact ends its run in `error`.
- **Bulk functions** return `{ run, problems }`. A problem has the item's index, id, code and message, and
  does not stop the others. Their run is `open` until every root exists.
- **Retry.** The artifact moves to the retry's run; a `RETRIED` event keeps the id of the old one, whose
  counts do not change. A document that failed to parse is parsed again; any other keeps its tree
  (Q-279, open). An acknowledgement is sent again as it was built. A merge batch's file that failed
  at its flush (an override hook error, `SERIALIZE_INVALID`, `FILE_TOO_LARGE`) goes back to the
  `flush` queue: its batch is still `flushing`, so the same members are written again with the
  current configuration, and the numbers come from the range the merged file owns (WP-714).
- **Objects of a retry.** Objects are written once, and the failed attempt may have stored some with an
  older configuration, so the keys of a retry have its run id: `<fileArtifactId>/<runId>/<chunkNo>.cdx`
  for a file or chunk, `<fileArtifactId>/<documentId>/<runId>.cdx` for a document, and
  `out/<yyyy>/<mm>/<dd>/<runId>/<fileArtifactId>` for outbound files. Artifacts are written once too:
  children the failed attempt had already created keep their trees and bytes. The retried artifact then
  gets a `RETRY_KEPT_ARTIFACTS` warning event, and a reprocess replaces them (Q-279, open).
- **Reprocess.** The new file is a child of the old one, so its documents get other ids. The old file and
  its descendants become `superseded`. A file with a descendant that is `queued` or `processing` is
  refused (Q-279, open).
- **Resend.** The sent file stays as it is; the new delivery is its child and has a `RESENT` event. A
  passthrough file sent under its original name keeps that name.

**Completion (CR-031).** The tracking store keeps the counts. `checkRun(deps, tenantId, runId)` completes
a run that is not open and whose `pending` is 0 in a snapshot read, with `error` if anything failed.
The framework calls it after every flip and for every message that finds no lease, before the message
is acknowledged. **Call it after an operator discard.** Before it completes the run it sends the flush
jobs of the run's `per-run` merge batches, then runs `EngineDeps.beforeRunCompletes`; both must be safe
to repeat.

## Deliver

`deliverStage` sends a file at `enveloped` through its channel and moves it to `sent`. The worker
passes the registered channel types as `EngineDeps.channels`.

- **Name.** Rendered from the channel's template, with dates from the artifact's `createdAt`. Each
  retry event carries the name, so a template changed between retries has no effect. Without a
  template, a passthrough file whose inbound file holds one document keeps its original name, and any
  other file is named by its artifact id (Q-267). The original name must pass `checkFilename`; one
  with a path separator or a control character ends in `CONFIG_INVALID`. A resend is named by the
  channel it goes out on, with dates from the `createdAt` of the file it repeats.
- **Filename hook (REQ-CH-001, CR-030, WP-319).** A channel whose settings name a `filenameHook`
  (`{ "mapping": "<code>" }`) sends each file under the name the hook returns. The hook is the
  snapshot bundle with that code and the highest version (Q-385). It wins over the template, whose
  rendered name it gets as `file.templateName`, and over a passthrough file's original name
  (SPEC-Q-389). It sees the file's editype, message type, id and references, the route code, the
  partners, `envelope.controlRef` and `envelope.test`; `filenameHint` and the envelope identifiers
  are unset. `ctx.now()` reads the time naming dates come from, and `Math.random` is seeded by the
  file id, so a retry gets the same name. The name passes the same check as the template's, then the
  temporary name and the skip rule apply as for any name. A hook that fails ends the file in `error`
  before anything is sent, with no backoff: `MAPPING_ERROR`, `MAPPING_TIMEOUT`, `MAPPING_MEMORY`,
  `MAPPING_FAILED` (with the tenant code) or `FIELD_MISSING`, with `details { hookKind, mappingId,
  versionId, line, column }` (SPEC-Q-390). A code with no bundle in the snapshot is `CONFIG_INVALID`.
  An operator retry runs the hook again. `dryRunRoute` shows the hook's name, or null when it fails.
  `HookRunner` and `callHook` in `src/hooks/` run any hook kind this way.
- **Skip rule (REQ-ENG-006, Q-267).** `OutgoingFile.mayHaveSent` tells an adapter that it may skip when
  the name exists with the same size. It is false on the first attempt, told by the artifact's version:
  1 when created, 2 under its first lease. It is also false when every earlier attempt recorded that it
  ended before the adapter opened the file: `uploadStarted: false` in a retry event or a `NOT_SENT`
  event. The handler reports a failed load of the config snapshot through the stage's `notRun`, so that
  is recorded too. An earlier attempt that recorded nothing crashed, failed after its upload or could
  not store the event, so it may have sent the file. A repeated attempt records `UPLOAD_STARTED` before
  it uploads; the first one does not, to save a write.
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

## Known re-run gaps (Q-257)

- **State writes.** A re-run after step 1 runs the body against the new state and applies its state
  writes again. So does a retry when a later document's side effects failed. A mapping that skips what
  its state says it has seen then skips the document. Allocations that did commit are safe: a re-run
  that reads them back gets the same numbers.
  **Warning:** in a job with several documents, side effects are committed one document at a time, so
  a counter `CONFLICT` on a later document re-sends the whole job (Q-273, Q-303, WP-301c), and each
  re-run applies the state writes of the documents that already committed again. With 20 free
  re-sends and 4 receives, that is up to 24 times instead of 4. A mapping that counts or accumulates
  in state over such a job over-counts.
- **Changed chunk objects (Q-272).** If a mapping's output depends on state it also writes, a re-run
  after step 2 lays the chunk object out differently. The re-run finds the first object with other
  bytes and ends in `error` `PAYLOAD_MISMATCH` before it writes a child, so no child points at wrong
  offsets; after a crash between steps 2 and 3 the file is `error`, not `ok` with unreadable outputs.
  The file has to be reprocessed. The state gap itself (records of the state a run read or wrote,
  Q-272 option 3) stays open.
- **Configuration.** A re-run loads the current snapshot. If a grammar changed after a crash between
  steps 2 and 3, the trees can differ from the stored object; the re-run then ends in `error`
  `PAYLOAD_MISMATCH` as above.
- **Events.** The framework appends an outcome's events after the flip, so they never repeat, but a
  crash or a failed append at that point loses them. The artifact keeps its status and error. Events
  a body appends itself can repeat.

## Chunks

`planChunks(bytes, editype)` returns ranges of at most 500 documents and 4 MiB (REQ-ENG-008, Q-218).
A file within both limits is one chunk covering the file. Otherwise a chunk spans whole documents
only, and envelope segments outside them belong to no chunk. A document over 4 MiB is a chunk alone.
The documents of a JSON file are the elements of its top-level array (Q-265). An array that is not
valid JSON is not cut: its one job fails the file with `PARSE_SYNTAX` (Q-275, open). CSV, fixed-width
and XML files, and a JSON object, are always one chunk.

## Translation rules

All functions are pure and follow the section 12 scoring table (REQ-PRT-010).

- `resolveTranslation(input, config)` returns the winning rule with its score and every scored
  candidate, best first. A miss is a result with `errorCode: 'NO_TRANSLATION'`, not an exception. If
  two rules still tie, the result is `errorCode: 'AMBIGUOUS_TRANSLATION'` and no rule fires (Q-262).
- `createTranslationResolver(config)` validates and indexes the rules once and returns a function
  that resolves one document. Use it for more than one document of a snapshot.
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
  documents. Any other error fails its document alone (Q-266). Positions in a document's
  error count from the start of the document.
- Interchange, group and message control numbers are recorded per sending partner (REQ-ENV-004), and
  repeats inside one file are found per partner too, whichever of its identifiers was used. A group
  or message number is stored with the numbers above it, `<interchange>/<group>/<message>`, because
  senders restart both in every interchange (Q-278, open). The received file owns its numbers, so a
  re-run, a retry, a reprocess and its other chunks do not count as repeats. Under policy `warn`, also the default,
  the job's artifact gets one `DUPLICATE_CONTROL_NUMBER` warning event that lists the repeats. Under
  `error`, a repeated interchange or group number fails the file, and a repeated message number fails
  its document.
- Error details over 4 KB are records in `<chunkNo>.issues-<hash>.cdx`; `details.ref` points there.

A `ProcessStep` starts once per job and gives a `DocumentStep`. Its `run` is called for each good
document in the same pass and may append output records to `context.cdx`. The function `run` returns
is called after the last document. It gets the final record references and gives what to commit, or
throws to fail the job. `close` is always called. `run` also gets the outbound documents the steps
before it made; on a passthrough route that is the parsed document itself, which needs no translation
rule and keeps its editype and message type. Without steps, documents stay `queued` at stage
`parsed`.

## Translate

`createTranslateStep()` resolves the rule of each document, runs its mapping and turns the outputs
into outbound `document` artifacts at stage `translated`. Their `tree` is an `output` record in the
job's chunk object. Rules, bundles and partners are indexed once per snapshot version.

| Mapping | Input document | Committed |
| --- | --- | --- |
| Ends normally | `ok` | Outputs, then emitted documents, and side effects |
| `ctx.skip(reason)` | `discarded`, with a `SKIPPED` event | Nothing else |
| `ctx.fail(code, message)` | `error` `MAPPING_FAILED` with `tenantCode` | Nothing else |
| Throws or passes a limit, or has over 100 side-effect items | `error` `MAPPING_*` or `FIELD_MISSING` | Nothing else |
| An output breaks its grammar's field rules | `error` `SERIALIZE_INVALID` with the issues | Nothing else |

- Errors after a mapping was chosen carry `details { mappingId, versionId }`, plus `line` and `column`
  when known (Q-139), and `output` (from 0) when one output is at fault.
- The input is created `ok`, without a lease of its own, to stay within the write budget
  (REQ-TRK-002). Failed and skipped inputs do go through a lease.
- One sandbox session is opened per job, on the first document that needs it.
- Side effects are committed after the last document. `JobReads` shows each document the counters and
  state of the documents before it, so documents of one chunk can share a counter. Jobs that run at
  the same time and share a counter still conflict; the later one is retried.
- One document commits at most 100 side-effect items (REQ-ENG-005): one per state key, one per counter
  call and one per counter. More is `MAPPING_LIMIT` for that document alone (Q-271, open).
- Store reads time out after 5 seconds (Q-248). A failed read retries the job. On the last attempt
  only its document ends in `error` (Q-270, open).
- `ctx.now()` is the time the file was received, so a re-run gives the same bytes (Q-270, open).
- Outputs that do not fit in the chunk object fail the file with `FILE_TOO_LARGE`.
- `ctx.chain(doc, { alt })` runs `doc` through the mapping that the rules give for its type and `alt`,
  with the same partners, in the same pass. Outputs of every mapping in the chain are children of the
  input document, in depth-first order, each with the version of the mapping that made it. Chained
  documents are not stored and not checked against their grammar (Q-277, open).
- A chain is one unit: its side effects are committed together, within the same 100 items, and a
  failure in any step fails the input. The error details then add `chainStep` (the input's own mapping
  is 1) and `chainPath`, the index of the chained document at each hop. The input records the version
  of the failing mapping.
- A chain has at most 5 hops. All its runs share `maxOutputDocuments` (Q-246; Q-277, open).
- `ctx.skip` in a chained mapping drops only that document, unless nothing else gave an output
  (Q-277, open).

## Envelope

`createEnvelopeStep()` follows translate. For each outbound document it takes the first outbound leg by
`seq` whose filters match and whose filter hook, if it has one, accepts the document
(`chooseOutboundLeg`). With merge policy `none` it writes one file under
`t/<tenant>/out/<yyyy>/<mm>/<dd>/<fileArtifactId>` (a retry adds its run id, see "Runs"), creates a `file` artifact at `enveloped` and sends
its deliver job. The document ends `ok`. A document of a leg that merges also ends `ok`: it joins a merge
batch (see "Merge batches").

| Problem | The document ends in `error` with |
| --- | --- |
| No leg matches | `NO_OUTBOUND_LEG` |
| The writer rejects the tree | `SERIALIZE_INVALID`, with the writer's issues |
| No profile, an incomplete one, an unknown password reference, or a transaction set with no GS01 | `CONFIG_INVALID` |
| An EDI document without a receiving partner | `PARTNER_UNKNOWN` |
| A leg's filter hook throws or returns no boolean | `MAPPING_ERROR` with `details.hookKind` `routeFilter` (Q-390: limits, `ctx.fail` and `require` keep their own codes; a hook mapping missing from the snapshot is `CONFIG_INVALID`) |

- **Filter hooks** (CR-030 decision 1, WP-320). `route.settings.outboundLegFilters` names a
  `routeFilter` hook per outbound leg, keyed by the leg's `seq`:
  `[{ "seq": 1, "hook": { "mapping": "ONLY_EU" } }]` (SPEC-Q-386). A leg whose filters match and that
  has a hook is chosen only when the hook's `matches(doc, ctx)` returns `true`; else the step tries
  the next leg by `seq`, and a document no leg takes ends `NO_OUTBOUND_LEG`. Hooks run only for legs
  whose other filters matched, in `seq` order, up to the leg chosen. A document that already carries
  its leg is never filtered, and every generated acknowledgement carries one (see "Acknowledgements"). The hook sees the route code,
  the partners and `envelope.test`; no control reference, sender or receiver, since nothing is
  numbered yet. `ctx.now()` is the time the inbound file arrived, so a re-run picks the same legs. A
  failing hook fails only its document, with the Q-390 code and `details { hookKind, mappingId,
  versionId, line, column }`; it never falls through to the next leg. The hooks of a job share one
  script session.

- **Profile.** Key by key, highest first: the receiver's own profile, the profile the leg names, the
  oldest profile of the editype without a partner. Q-274 is decided (2026-12-24): its conservative
  readings stand, so a leg may also name the receiver's own profile, and a named profile of another
  partner or editype is `CONFIG_INVALID`.
- **Control numbers.** Counters `ctl:x12:isa|gs|st:<partnerId>` and `ctl:edifact:unb|unh:<partnerId>`.
  The file artifact owns the allocations, so a re-run gets the same numbers. Each document is first
  written with trial numbers, so a rejected one uses none up. `controlRef` is ISA13 or UNB 0020.
- **Wrap-around limits.** `controlNumberLimits` (`isa`, `gs`, `st` for X12; `unb`, `unh` for EDIFACT)
  sets the highest number a level writes; the one after it is 1, with the same padding. Unset means
  the highest number the element holds. Changing a limit changes the next number written; the counter
  is never reset (Q-274, Q-335). Merged files use the same limits.
- **GS01.** 850, 810, 856, 997 and 999 have derived functional ids (`PO`, `IN`, `SH`, `FA`) that a
  profile cannot change. Other X12 transaction sets take theirs from `functionalIds`, a map from the
  transaction set id to GS01, for example `{ "855": "PR", "ZZ1": "ZZ" }`; an invented set id is fine
  and `FA` is refused (Q-1193). `x12FunctionalId` in `@spur/domain` resolves it. A set in neither is
  `CONFIG_INVALID`.
  A merged file has one group per GS01, in order of first use.
- **Layers.** Both fields are nested objects: a higher profile layer replaces either as a whole, like
  `separators` (Q-335).
- **Dates** in the envelope are the time the inbound file was received, in UTC. A re-run must give the
  same bytes.
- **Passwords.** The profile holds SecretStore references (Q-199). The entry's `password` field is
  written to UNB S005 or UNG 0058. Errors name the setting, never the value.
- **Test flag.** ISA15 follows the document. UNB 0035 is set when the document or the profile says test.
- **Override hooks** (WP-321, CR-030 decision 2). When the resolved profile names an `overrideHook`
  (a mapping code, Q-385), the step runs that `envelopeOverride` hook on the outbound document before
  any number is allocated. The hook sees the document, the route's code, the document's partners and
  `envelope.test`; its clock is the envelope time and its random seed the document's id, so a re-run
  gives the same bytes. Each address it returns must be in the profile's `overridableFields`, and its
  value replaces the settings field the address maps to; the result must pass the complete settings
  schema. An empty object changes nothing.
  - Addresses a profile may list (Q-387): X12 `ISA01` to `ISA08`, `GS02`, `GS03`; EDIFACT
    `UNB.S002.0004`, `.0007`, `.0008`, `UNB.S003.0010`, `.0007`, `.0014`, `UNB.0026`, `UNB.0029`,
    `UNB.0032`, and `UNG.S006.0040`, `UNG.S006.0007`, `UNG.S007.0044`, `UNG.S007.0007`
    (`X12_OVERRIDABLE_ADDRESSES`, `EDIFACT_OVERRIDABLE_ADDRESSES` in `@spur/domain`). Control numbers,
    counts, dates and times, the test indicator and passwords always come from the engine.
  - An address the profile does not list, or a value the schema refuses (an ISA06 of 16 characters),
    is `MAPPING_ERROR` naming the `address`. A failing hook ends the document with its Q-390 code
    (`MAPPING_ERROR`, `MAPPING_FAILED` with the tenant code, `MAPPING_TIMEOUT`, `MAPPING_MEMORY`,
    `FIELD_MISSING`) and `details { hookKind: 'envelopeOverride', mappingId, versionId, line, column }`.
    No control number is used up.
  - Merged files (Q-748): a document whose leg merges joins its batch without running the hook. The
    flush job reads the profile at flush time and, if it names a hook, runs it once per batch on the
    first member in member order, before any number is taken; its values apply to the whole
    interchange. A hook error fails the merged file with the hook's code (the batch stays
    `flushing`, its documents `ok`); fix the hook and retry the batch file with `retryArtifacts`. Each process job and each flush job that runs hooks opens one hook session and
    always closes it. Generated 997, 999 and CONTRL documents run the hook like any other; a TA1
    never does.
  - The UNG addresses apply only when the EDIFACT profile has `groups`. Without it they are left out,
    with a warning log line `envelope.override_ignored` naming the `field`, so an override never
    switches UNG/UNE wrapping on (WP-714).

## Merge batches

Legs with merge policy `per-run` or `window` (WP-306b, section 8 stage 4) write one file per batch.

- **Envelope step.** The document is checked with a trial write, as for `none`, and stored as an `output`
  record of the chunk object: its tree for EDI, its bytes for JSON. Other editypes have no form for
  several documents in one file, so their documents end in `CONFIG_INVALID` (Q-282, open). A TA1 is
  never merged.
- **Merge key** (`mergeKeyOf`): UUIDv5 of the leg id, the receiving partner, the editype, the message
  type and the test flag, plus the run for `per-run`. A window key has no run, so documents of several
  runs share a batch.
- **Batch ids** (`batchIdOf`): UUIDv5 of the merge key, a slot and a generation. The slot is the window
  number for `window` and 0 for `per-run`. Everyone who opens a batch at the same time proposes the same
  id, so one batch is created. While the proposed batch exists and is no longer open, the generation goes
  up: a document that arrives after its batch moved to `flushing` goes to a new batch.
- **The batch's file.** When a batch opens, its `file` artifact is created `queued` at `translated`
  with `counted: false` (CR-031) and the id `mergeFileIdOf(mergeKey, batchId)`. Its first event,
  `MERGE_BATCH`, names the batch, because a job carries only an artifact id. Each document links to it.
- **Commit** (step 4): open the batch, create the file, then, if it has no `MERGE_BATCH` event yet, send
  a `window` batch's delayed flush job or add a `per-run` batch's file to the run's index batch
  (`runIndexOf`), and record the event. Then link each document to the file, and only then add it as a
  member (idempotent per document), so every member has a link. Before any of this, a document that
  already is a member of the batch of a file it links to is left out: a job run again after the batch
  closed, or after an operator retry moved the work to another run's key, never merges it twice.
- **Flush trigger.** A `window` batch's flush job is delayed until the window ends; the queue delays at
  most 900 s, so a longer window is waited for in steps. A `per-run` batch is flushed by the completion
  check: once the run has no work left, it sends a flush job for each file in the run's index batch.
- **`flushStage`** (queue `flush`) leases the batch's file, moves the batch `open` to `flushing`, reads
  every member in key order, and writes one interchange: one ISA with a GS per GS01, or one UNB, with
  fresh control numbers owned by the outbound file (call index: the group's or the document's place).
  JSON documents become one array. The envelope date is the batch file's `createdAt`. It moves the batch
  to `flushed` and completes the batch's file `ok` at `enveloped`. The bytes go into a new outbound
  `file` artifact, the batch file's child, `queued` at `enveloped` and also not counted, and its deliver
  job is sent (Q-282, open). An empty batch ends `discarded`.
- **Safe to repeat.** A batch already `flushing` or `flushed` is taken as it is, numbers are read back,
  and a duplicate flush job finds no lease. A merged file does not hold its run open.

## Acknowledgements

After the last document, the process job answers the sending partner as `attributes.acknowledgement` says
(REQ-ACK-001, REQ-ACK-002). `src/acks/` builds the trees; the envelope step sends them (`DocumentStep.send`)
through the configured leg, or the first leg of the route that matches the acknowledgement.
Route filter hooks never apply to acknowledgements (WP-320). The generator picks the leg once
(`acknowledgementLeg`, without hooks), reads the 999 ST03 (Q-445) and the TA1 separator check (Q-446)
from that leg's profile, and sets the leg on the document. The envelope step then writes it with
the same profile. A restart finds the leg again the same way.

- **997 and 999**: one per functional group. The grammar comes from the tenant, and the records are found
  by their place in it, not by segment id (Q-276). Without a grammar nothing goes out, a TA1 neither, and
  the inbound file gets an `ACK_NOT_SENT` warning event (Q-258).
- **TA1**: one per interchange when `ta1` is set. It reports on the envelope only.
- **CONTRL**: one per interchange (WP-308a), in the layout of TRADE/WP.4/R.1186, CONTRL version 2
  release 2, from a tenant or shared grammar `CONTRL_22`. The UNECE-derived CONTRL pack is not committed
  (Q-1095); tests use the invented grammar `packages/grammar-packs/test-grammars/edifact/CONTRL_22.yaml`,
  which has the same structure and code values in Spur's own wording. Message level reports every message
  with its errors (UCS, UCD); interchange level sends action 7 and a UCM with action 4 for each rejected
  message, also when every message is rejected (R.1186 Annex A example 11, Q-276 point 4). UCI action 4
  is only for an error of the interchange itself: a broken envelope, or functional groups mixed with
  loose messages (code 30). With functional groups the messages go under a UCF. CONTRL messages in the
  inbound interchange are left out. A syntax version 4 interchange is answered with the same syntax
  version 3 CONTRL (Q-276 point 8). The CONTRL interchange has no UNG and asks for no acknowledgement.
- An acknowledgement (GS01 `FA`, `CONTRL`) is never acknowledged.
- A file whose envelope is broken is rejected as a whole. An unknown partner or missing configuration
  sends nothing, because a retry can still parse the file.
- Control numbers are recorded only by the job that parses a document, not when it is read again for an
  acknowledgement. A file refused for a repeated interchange or group number is not answered. A document
  refused for a repeated message number is reported by its content, so it can be accepted (Q-278, open).
- A group or interchange that spans chunk jobs is answered by the job that holds its last document. That
  job parses again the documents of the group or interchange that are in other chunks. One it cannot read,
  for example without a grammar, is rejected in the acknowledgement and never fails the job (Q-276 point 9).
- `ACK_NOT_SENT` events are on the received file, never on a chunk (`StageOutcome.otherEvents`). Each job
  writes its own, so a file with groups that end in several chunks can have several.
- Ids come from the inbound file and the number of the interchange or group, so a re-run sends nothing
  twice. The acknowledgement's file has the inbound file as parent.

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

An object has at most 500 `tree` records and 16,000,000 bytes, index included. `output` records count
only towards the bytes (Q-265). The writer refuses more with `FILE_TOO_LARGE`.

Each stored tree of a document (a `tree` record, or a translate output's `output` record) is followed
by an `output` record of the same artifact, `{ "grammar": { "messageType", "version" } }`: the grammar
the tree was checked with. A retry writes the document with that grammar again (SPEC-Q-540, WP-324).
An object written before WP-324 has no such record; a retry then looks the grammar up as before.

## Logs and metrics

`ctx.log` adds `tenantId`, `runId`, `artifactId`, `stage` and `traceId` to every line. Never pass it
payload content. `ctx.metrics.emit` writes CloudWatch embedded metric lines in namespace `Spur`.
