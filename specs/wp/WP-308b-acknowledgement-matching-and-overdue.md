# WP-308b: Acknowledgement matching and the overdue sweep
Phase: P3 · Packages: specs/cr (step 1); packages/engine (acks), and after CR approval packages/tracking and the tracking adapters the CR names · Depends on: WP-308, WP-308a, WP-307, WP-317
Requirements: REQ-ACK-003, REQ-ACK-004, REQ-ENG-060..064; section 8 stage 6 "Acknowledge"; section 7 GSI1 (ack match) and GSI2 (ack due); section 16 metric `AckOverdue`

## Goal
Inbound 997, 999 and CONTRL documents are matched to the outbound interchanges they acknowledge through GSI1, by partner and control numbers (GS06 and ST02; UNB reference and UNH reference). The outbound file's `ackState` becomes `accepted`, `partial` or `rejected`; `rejected` puts an Errors queue entry with `ACK_REJECTED` on it (REQ-ACK-003). The overdue sweep reads GSI2 for items with `ackState = expected` whose `ackDueAt` has passed, sets them `overdue` and raises `ACK_OVERDUE` (REQ-ACK-004). The sweep is a function here; WP-311 schedules it every 15 minutes.

## Step 1: change request
The frozen `TrackingStore` has no method that changes `ackState`, or sets `error`, on an artifact whose status is `ok`: `completeStage` and `transitionStatus` both go through the status table, which has no `ok -> ok` or `ok -> error` move, and `takeLease` needs `queued`. Matching (REQ-ACK-003) and the overdue sweep (REQ-ACK-004) both need one. The builder first writes `specs/cr/CR-xxx.md` proposing a conditional, versioned acknowledgement update (for example `updateAckState(tenantId, id, { from, to, error?, expectVersion })`, keeping GSI2 in step), and stops until it is approved (AGENTS.md). The method must also accept a file with no `ackState`, because an acknowledgement that nobody was waiting for is still recorded (CR-032 point 3). Q-258 records the gap, and the spec owner confirmed this first step on 2026-12-23.

## Inputs
- Section 8 stage 6; section 12 REQ-ACK-003, REQ-ACK-004; section 7 GSI1 and GSI2 shards.
- `TrackingStore.findByControlRef` (GSI1, oldest first), `listAckDue(bucket, shard)` (GSI2), `completeStage`, `appendEvents`.
- WP-307 (outbound files carry `ackState = expected`, `ackDueAt` and their control reference); WP-303 parsed inbound documents; WP-308 acknowledgement grammars (Q-258).

## Deliverables
- Matching step in the process job: when a parsed inbound document is a 997, 999 or CONTRL (by message type), read the acknowledged control numbers and statuses from its tree, find the outbound interchange through `findByControlRef`, and set `ackState`: all accepted gives `accepted`, some rejected gives `partial`, all rejected gives `rejected`. An acknowledgement that matches nothing gets a warning event and is kept.
- `ACK_REJECTED` handling: the section 8 status table has no move from `ok` to `error`, so, as Q-258 point 2 decides, matching records `ackState = rejected`, an `error`-level `ACK_REJECTED` event, and the error on the artifact through the step 1 method, without a status change.
- `sweepOverdueAcks(now)`: walks the GSI2 hour buckets up to `now` and the 8 shards with paging, sets `overdue` for items past due, appends an `ACK_OVERDUE` event and emits `AckOverdue`. Idempotent: a second sweep changes nothing.

## Acceptance criteria
- [ ] AC1 A 997 accepting GS06 `17` and ST02 `0001` from a partner sets the matching outbound file to `accepted` via GSI1 (section 18 minimum "matched via GSI1", REQ-ACK-003).
- [ ] AC2 A 999 rejecting one of two transaction sets gives `partial`; rejecting both gives `rejected` and an `ACK_REJECTED` event and error field on the outbound file (REQ-ACK-003, Q-258).
- [ ] AC3 A CONTRL with UNB and UNH references matches the outbound EDIFACT interchange (REQ-ACK-003).
- [ ] AC4 An acknowledgement from a different partner with the same control numbers does not match (REQ-ACK-003).
- [ ] AC4a A 997 for a file whose partner has `acknowledgesOurFiles` off is still matched and sets `ackState`; the file never becomes `overdue` (CR-032).
- [ ] AC5 The sweep marks an item due an hour ago `overdue` with an `ACK_OVERDUE` event, leaves items not yet due alone, and a second run changes nothing (REQ-ACK-004).
- [ ] AC6 Items acknowledged before the sweep are not marked overdue (REQ-ACK-004).

## Test plan
- Unit tests in `packages/engine/test/acks/` with the memory tracking store (GSI1 and GSI2 emulation) and a fake clock.

## Out of scope
- Scheduling the sweep and the housekeeping entry point (WP-311). Tenant alert delivery for `ACK_OVERDUE` (section 16 tenant alert rules; not in P3).

## Size
About 800 lines with tests.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
