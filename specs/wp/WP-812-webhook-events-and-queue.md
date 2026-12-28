# WP-812: Event webhooks: events from the tracking stream and the `webhook` queue (CR-092)
Phase: P8 · Packages: packages/ports (`queue.ts` `QueueName`), packages/domain (`jobMessageSchema` webhook member, `WebhookEvent` schema), packages/adapters-local and packages/adapters-aws (queue name), apps/indexer (event derivation and batching), apps/worker (handler map entry, stub until WP-813) · Depends on: WP-811, WP-312, WP-713, WP-301, WP-313
Requirements: REQ-API-016, REQ-ENG-009; section 8 batching rules; CR-092; Q-961

## Goal
The indexer turns tracking changes into the five document events, matches them against the snapshot's
subscriptions and sends one `webhook` job per subscription per stream batch, holding up to 200
events, never one message per document. Matching and sending never delay indexing; a failure is logged,
counted and retried by the stream as indexing already is.

## Inputs
CR-092 as approved; the indexer's stream handling and alert evaluation (WP-312, WP-713) as the place
and pattern; `JobQueue.send` batching (REQ-ENG-009).

## Deliverables
1. `'webhook'` in `QueueName`, `isQueueName`, the memory, ElasticMQ and SQS adapters and every
   handler map.
2. `WebhookEvent` schema: event id (UUIDv5 of artifact id, event type and the change's version, so a
   stream redelivery gives the same id), type, time, artifact id, kind, direction, partner codes,
   message type, business and control refs, stage, status, ack state, error code, test flag.
3. Derivation from old and new images: `received`, `translated`, `sent`, `acknowledged`, `failed`
   per CR-092 section 4; matching by event type, partner, message type and `includeTest`.
4. Batching per subscription, splitting at 200 events or 200 KB.

## Acceptance criteria
- [ ] AC1 A stream batch with 1,000 matching changes for one subscription produces 5 jobs, not 1,000
  (REQ-ENG-009).
- [ ] AC2 Each of the five events is produced exactly for its transition and not for unrelated updates
  (table-driven test over old and new images).
- [ ] AC3 A redelivered stream batch produces events with the same ids.
- [ ] AC4 Filters: partner, message type and test-document filters each exclude non-matching events.
- [ ] AC5 No event field holds payload content, a tree, a blob key or a file's bytes (schema test over
  the event type, REQ-API-016).
- [ ] AC6 A failing queue send does not stop indexing of the batch; it is logged and counted
  (`WebhookEnqueueFailed`) and the stream retry repeats only the send.
- [ ] AC7 Every queue adapter accepts and delivers a `webhook` job (adapter suites).

## Test plan
Unit tests of derivation and batching; indexer tests with the memory runtime; queue adapter suites
against ElasticMQ.

## Out of scope
Delivery, signing, retries and log (WP-813); infrastructure (WP-813).

## Frozen contracts
`packages/ports/src/queue.ts` through CR-092.

## Size
About 900 to 1,200 changed lines.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
