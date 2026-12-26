# 8. Processing pipeline

Every file moves through six logical stages that run as four physical jobs: ingest, process, flush and deliver. Stages write new artifacts rather than changing old ones, and leases plus deterministic ids make every job safe to repeat.

```mermaid
flowchart LR
  subgraph ING["ingest job"]
    R["Receive<br/>store first"]
  end
  subgraph PROC["process job, one pass"]
    PA["Parse<br/>validate"] -.-> TR["Translate<br/>sandboxed"] -.-> EN["Envelope<br/>number, wrap"]
  end
  subgraph DEL["deliver job"]
    DE["Deliver<br/>send, retry"]
  end
  R -->|SQS| PA
  EN -->|SQS| DE
  EN -.->|if merging| MB["Merge batch<br/>per-run, window"]
  MB -->|flush job| DE
  DE -.-> AK["Acknowledge<br/>match, sweep"]
  TR -->|fails after retries| ERR["Error with a code<br/>operators retry, reprocess or discard"]
  ERR -->|retry at failed stage| PA
```

Solid arrows are SQS queues between jobs; dotted arrows are hand-offs without a queue.

Only job boundaries cross a queue; inside the process job, parse, translate and envelope run in one pass. A stage that still fails after automatic retries lands in the Errors queue, and a retry restarts exactly that stage.

## Stages

1. **Receive** (REQ-ENG-010..014). A channel adapter fetches or accepts bytes. The bytes are stored under `in/` before anything else, then a `file` artifact is created (direction `in`, stage `received`). The duplicate check against inbound-seen items applies the channel’s policy. One process job is sent, or several chunk jobs for a large file.
2. **Parse** (REQ-ENG-020..027). Editype comes from the route’s inbound leg; `auto` sniffs the first bytes (`UNA` or `UNB` means EDIFACT, `ISA` means X12, `<` means XML, `{` or `[` means JSON; `STX=` means TRADACOMS; `EDI_DC40` at offset 0 means IDoc; the zip signature `PK\x03\x04` at offset 0 means xlsx; `template` is never sniffed (CR-043, Q-790)). Decode charset, parse and validate the envelope, split into documents. Resolve partners from envelope identifiers using the config snapshot. Each document becomes a `document` artifact pointing at its byte range in the inbound file; its tree is a record in the chunk object. If the partner’s profile asks for it, an acknowledgement is produced. Passthrough routes skip translation.
3. **Translate** (REQ-ENG-030..038). Resolve the translation rule (section 12), load the mapping bundle from the snapshot, run it in the sandbox. Each output tree becomes an outbound `document` artifact at stage `translated`, stored as a record in the same chunk object. A mapping may chain an output into another translation, up to depth 5. Zero outputs plus `ctx.skip()` marks the input `discarded`. An inbound 997, 999 or CONTRL that no translation rule matches skips translation and ends `ok` (Q-285).
4. **Envelope** (REQ-ENG-040..047). Pick the outbound leg whose filters match (partner, editype, message type, test flag; first match by `seq`) and serialize the tree with its grammar. Merge policy `none` writes one outbound file per document in the same job. `per-run` and `window` add the serialized document to a merge batch; a flush job later joins the batch once the run’s pending count reaches zero or the window’s delayed message arrives. Control numbers come from counters. The file artifact reaches stage `enveloped` and a deliver job is sent.

   A merge batch holds at most `maxDocuments` documents and `maxBytes` bytes of serialized documents. A document that would take the batch over either limit closes the batch: the batch is flushed at once, and the document joins the next batch of the same merge key. One merge key may therefore produce several outbound files in one run or window. A single document larger than `maxBytes` fails with `FILE_TOO_LARGE` (CR-040).
   - Defaults: `maxDocuments` 5,000 and `maxBytes` 40 MB (below the 50 MB cap of NFR-06, which leaves room for the envelope segments). Both are platform limits in v1; a leg may set lower values in `merge_policy` (jsonb, so the frozen db schema does not change; `mergePolicySchema` is in `packages/domain`, not frozen).
   - The next batch is the next *generation* of the same slot. `packages/engine/src/envelope/merge.ts` already proposes generation `n + 1` when batch `n` is `flushing` or `flushed`, and batch ids are UUIDv5 of merge key, slot and generation, so the rule is deterministic and a re-run joins the same batches.
   - The early flush uses the existing job: the join that fills the batch closes it (`open` to `flushing`) and sends its `flush` job. For `per-run`, CR-031's completion check and WP-306c's guard must treat a batch closed by the cap as due, even though its run is not complete.
   - REQ-ENG-015 (fast path) is not affected: it covers merge policy `none`.
5. **Deliver** (REQ-ENG-050..055). The outbound channel adapter sends the file using a deterministic name. Success moves it to `sent` and, if an acknowledgement is expected, sets `ackState = expected` and `ackDueAt`. Failure retries on the backoff schedule 1, 5, 15, 60, 240 minutes, then `error` with the channel’s error code.
6. **Acknowledge** (REQ-ENG-060..064). Inbound 997, 999 and CONTRL documents are matched to outbound interchanges by partner and control numbers, through GSI1 (EDIFACT, by UNB reference) or the outbound control-number item (X12, by GS06) (CR-034); `ackState` becomes accepted, partial or rejected. The overdue sweep runs every 15 minutes over GSI2.

## Physical jobs

| Job | Runs stages | Unit of work | Character |
| --- | --- | --- | --- |
| `ingest` | Receive | One pushed file, or one poll of a channel that fans out one ingest per remote file | I/O bound |
| `process` | Parse, translate, envelope for merge `none`, acknowledgement matching | One file, or one chunk of up to 500 documents | CPU bound; one QuickJS runtime reused across the chunk |
| `flush` | Envelope for merged batches | One merge batch | Short, triggered by run completion or a delayed message |
| `deliver` | Deliver | One outbound file | I/O bound; backoff through SQS delays |

- REQ-ENG-008 Chunking: a file whose envelope scan finds more than 500 documents, or that is larger than 4 MiB, is split into chunk jobs by byte range, each under both limits. The scan is a tokenizer pass that builds no trees. The parse stage tokenizes one document byte range at a time, so only a single document's records count against the node cap (REQ-GRM-004, Q-191, Q-218).
- REQ-ENG-009 SQS batching: event source batch size 10 with partial batch responses; senders use batch sends of up to 10 messages.
- REQ-ENG-015 Fast path: a single-document file with merge policy `none` goes from arrival to delivery with at most three queue messages.

## Artifact status

Status is one of `queued`, `processing`, `ok`, `error`, `discarded`, `superseded`. Stage says where the artifact is. Allowed transitions live in one table in `packages/domain`, and illegal transitions throw (REQ-ENG-001).

| From | To | Trigger |
| --- | --- | --- |
| queued | processing | Stage handler takes the lease |
| processing | ok | Stage committed; children created |
| processing | error | Stage failed after its retries |
| processing | queued | Lease expired (crash recovery) |
| error | queued | Operator retry |
| error, ok | superseded | Operator reprocess creates a fresh lineage branch |
| queued, error | discarded | Operator discard |
| processing | discarded | `ctx.skip()` during the stage (Q-023) |

## Idempotency and leases

- REQ-ENG-002 A job message is `{ tenantId, artifactId, stage, attempt, runId, traceparent, chunk? }`, where `chunk` holds index, offset and length. Handlers load everything else from the tracking store and the config snapshot.
- REQ-ENG-003 A handler takes a lease with one DynamoDB conditional update on the artifact item: set `status = processing`, `leaseUntil = now + 5 minutes` where the stage matches and status is `queued`, or the lease has expired. A failed condition means a duplicate delivery: acknowledge and stop.
- REQ-ENG-004 Child artifact ids are UUIDv5 of parent id, stage and index, written with a conditional put on non-existence, so a repeated job creates no duplicates.
- REQ-ENG-005 Commit order: apply each document’s side effects (counter allocations, state writes) in one transaction of at most 100 items; write payload objects; write child items and links in batches; send next jobs; flip the parent to `ok` with a conditional update on its version. The jobs go out before the flip, so a crash between the two leaves the parent `processing` with an expiring lease. The stuck-lease sweep over GSI3 requeues it and re-sends its job. The re-run recreates the children with the same ids (REQ-ENG-004), and repeated child jobs find no lease and are dropped (REQ-ENG-003). A crash at any step is repaired by re-running the job, which repeats each step idempotently (Q-257; the gap Q-257 lists for state writes is open; CR-031 closes the one for run counts). Side effects go first so that a counter moved by another job fails the commit before anything is stored, and a re-run reads its own allocations back (Q-261). A re-run that finds an object of its own already stored keeps it when the bytes are equal and fails with a non-retryable error when they differ (Q-272). A job whose side-effect commit failed because a counter moved is sent again after a short spread delay and does not use up an attempt, up to 20 times (Q-273, Q-303).
- REQ-ENG-006 Outbound delivery is at least once. Where the protocol allows, adapters upload to a temporary name and rename, and skip if the final name already exists with the same size. They never skip on a file artifact's first delivery attempt, because a file of that name and size is then another file (Q-267).

## Run modes

| Mode | Starts from | What happens |
| --- | --- | --- |
| Scheduled | EventBridge Scheduler or node-cron | Polls the route’s inbound channels; one run per route per tick, skipped if the previous run still holds the channel lease |
| Event | S3 inbox object, http-in POST, Transfer Family upload, SES inbound | Receives exactly that file |
| Manual | UI or CLI `runRoute`, `submitInbound` | Same as scheduled, or one uploaded file |
| Retry | Selected `error` artifacts | Requeues each at its failed stage with current configuration |
| Reprocess | Selected inbound files | Marks old descendants `superseded`, restarts at parse with current configuration |
| Resend | Selected sent files | Delivers the same bytes again, optionally to another channel; recorded as a new delivery event |

## Error codes

`PARSE_SYNTAX`, `PARSE_STRUCTURE`, `FIELD_INVALID`, `ENVELOPE_INVALID`, `PARTNER_UNKNOWN`, `NO_TRANSLATION`, `AMBIGUOUS_TRANSLATION`, `MAPPING_ERROR`, `MAPPING_TIMEOUT`, `MAPPING_MEMORY`, `MAPPING_LIMIT` (output-document count, chain depth, state writes or side-effect items over their REQ-SCR-003 limit; Q-228, CR-026, Q-271), `MAPPING_FAILED` (raised by `ctx.fail`, carries the tenant’s own code), `SERIALIZE_INVALID`, `NO_OUTBOUND_LEG`, `CHANNEL_AUTH`, `CHANNEL_UNREACHABLE`, `CHANNEL_REJECTED`, `DUPLICATE_FILE`, `DUPLICATE_CONTROL_NUMBER`, `FILE_TOO_LARGE`, `ACK_REJECTED`, `ACK_OVERDUE`, `FIELD_MISSING` (raised by the SDK's `require`), `CONFIG_INVALID`, `GRAMMAR_INVALID`, `ILLEGAL_TRANSITION`, `NOT_FOUND`, `CONFLICT`, `INTERNAL`, `PAYLOAD_MISMATCH` (a re-run of a stage produced other bytes than the object an earlier run of it stored; not retryable; Q-272, Q-304). Each code has a default severity, a retryable flag and a help text shown in the UI (REQ-ENG-007).

`MAPPING_ERROR`, `MAPPING_TIMEOUT`, `MAPPING_MEMORY`, `MAPPING_LIMIT` and `MAPPING_FAILED` errors carry `details { mappingId, versionId, line, column }`, where `line` and `column` locate the mapping source position when known (Q-139), so the console can open the mapping at the failing line.
