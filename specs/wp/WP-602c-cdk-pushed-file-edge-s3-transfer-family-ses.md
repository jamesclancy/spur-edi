# WP-602c: Pushed-file edge: `job-ingest`, S3 inbox events, Transfer Family SFTP and AS2, SES inbound
Phase: P6 · Packages: infra/cdk, apps/worker (new `src/lambda/receive-event.ts` and its tests) · Depends on: WP-602, WP-402, WP-403, WP-406, WP-407, WP-409, WP-604b
Requirements: REQ-ARC-005, REQ-CH-010, REQ-SEC-003, REQ-SEC-011, NFR-08; section 4 (Inbound edge: S3 events, Transfer Family SFTP and AS2, SES inbound); section 7 (`t/<tenantId>/inbox/<channelId>/<uploadId>`); section 8 "Run modes" (Event); section 11 rows `s3`, `sftp-server`, `ses-in`, `as2`; Q-053, Q-134, Q-264, Q-691

## Goal
Files that partners push reach the engine in AWS. A `job-ingest` function outside the VPC receives
S3 `ObjectCreated` events for the inbox prefix (covering `s3` push, `sftp-server` uploads and `ses-in`
mail) and Transfer Family AS2 events from EventBridge: payload receipts are received as files
(Q-134), MDN and send-failure events are recorded on the outbound artifact (Q-053, Q-264). A
Transfer Family server offers SFTP and AS2 with its logging role; an SES receipt rule set stores
mail for tenant addresses in the inbox prefix. Proven by synth and assertion tests and by unit tests
of the event router.

## Inputs
- `packages/channels/src/s3/event.ts` (`s3EventSchema`, inbox key parsing), `as2/inbound.ts` (`receiveAs2Event`), `as2/mdn.ts` (`handleAs2Event` and the event detail types), `ses-in/adapter.ts`, the receive sink.
- Q-691 (`job-ingest` receives pushed files and records AS2 MDN events; invoked asynchronously with an on-failure DLQ), Q-134 (AS2 payload event is the only trigger for `as2` inboxes; no S3 notification for them), Q-264 (receipts for files sent under their own names).
- WP-602 outputs and function construct; WP-604b `aws` adapter set.

## Deliverables
1. **Entry** `apps/worker/src/lambda/receive-event.ts`: validates the event with Zod and routes by shape: S3 `Object Created` events delivered through EventBridge (deliverable 3) are mapped to the same parsed inbox object that `s3/event.ts` produces and go to the S3 inbox receive path; EventBridge events with source `aws.transfer` and detail type `AS2 Payload Receive Completed` go to `receiveAs2Event`; `AS2 MDN Receive Completed`, `AS2 MDN Receive Failed` and `AS2 Payload Send Failed` go to `handleAs2Event`; anything else is logged (no payload content) and dropped. A failed record throws so the asynchronous retry and on-failure destination apply.
2. **`job-ingest` function** outside the VPC, async invoke config with bounded retries and an SQS on-failure destination; IAM: get on the inbox prefix, put on `in/`, the table, the process queue, KMS.
3. **S3 events through EventBridge**: the payload bucket sends events to EventBridge, and a rule matches `Object Created` with an object key wildcard `t/*/inbox/*` to `job-ingest`. A plain S3 notification cannot filter on a key segment after the tenant id, and would invoke the function for every payload write. The router still checks the key, skips `as2` channels' inbox objects (Q-134), and ignores any other key without error.
4. **Transfer Family**: one server with SFTP and AS2 protocols per config (endpoint type and security policy with TLS 1.2 or later), a logging role, and a role for user and agreement home directories scoped to the inbox prefix of the payload bucket; agreements and connectors are tenant configuration referenced by id in channel settings (REQ-CH-010) and are not created by CDK.
5. **EventBridge rule** for the four Transfer Family AS2 detail types to `job-ingest`.
6. **SES inbound**: a receipt rule set with an S3 action into the inbox prefix for the configured mail domain (Route 53 and domain verification are configuration; the rule set is created inactive unless config enables it, since only one rule set per region can be active).
7. Outputs: Transfer Family server id and endpoint, SES rule set name.

## Acceptance criteria
- [ ] AC1 Unit test: an EventBridge S3 `Object Created` event for `t/<tenant>/inbox/<channel>/<uploadId>` on an `s3` or `sftp-server` channel is received as exactly that file; a non-inbox key and an `as2` channel's inbox key are ignored without error (section 8 Event, Q-134).
- [ ] AC2 Unit test: an `AS2 Payload Receive Completed` event is received through `receiveAs2Event` with the AS2 ids in the file's metadata (Q-134).
- [ ] AC3 Unit test: `AS2 MDN Receive Completed`, `AS2 MDN Receive Failed` and `AS2 Payload Send Failed` events append the event on the outbound file artifact found from the object key, including a file sent under its own name (Q-053, Q-264, REQ-CH-010).
- [ ] AC4 Unit test: an event the router does not know is dropped with a log line that has no payload content; a receive failure rejects, so the invocation is retried (REQ-CON-008, NFR-08).
- [ ] AC5 `job-ingest` has no VPC configuration, an async on-failure SQS destination, and may read only the inbox prefix and write only `in/` objects in the payload bucket (section 4, REQ-SEC-011, Q-691).
- [ ] AC6 The bucket has EventBridge notifications on and a rule sends `Object Created` events matching the key wildcard `t/*/inbox/*` (and no other key) to `job-ingest`; an EventBridge rule sends the four AS2 detail types from `aws.transfer` to `job-ingest` (Q-134, Q-053).
- [ ] AC7 The Transfer Family server offers SFTP and AS2 with a TLS 1.2 or later security policy, and its user role is limited to the inbox prefix (REQ-SEC-004, REQ-SEC-011).
- [ ] AC8 The SES receipt rule stores mail in the inbox prefix with KMS encryption and is inactive unless the config enables it.

## Test plan
- `apps/worker` unit tests for the router with memory adapters and recorded event fixtures written from the AWS event documentation (no third-party EDI material).
- Assertion tests for the inbound stack.

## Out of scope
- Creating Transfer Family agreements, profiles, connectors or SFTP users per tenant (tenant configuration). The local AS2 stub (unchanged). The `http-in` edge (WP-602b).
- Domain verification and DNS for SES (configuration, WP-603 for domains). Deploying (Q-690).

## Size
About 800 to 1,200 changed lines with tests.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
