# WP-313: S3 and SQS adapters for the local stack, and the `local` adapter set
Phase: P3 · Packages: packages/adapters-aws (S3 BlobStore, SQS JobQueue and JobConsumer, local adapter set), packages/adapters-local (`createAdapters` hand-off only) · Depends on: WP-003, WP-010, WP-011, WP-518
Requirements: REQ-ARC-001, REQ-ARC-002, REQ-ARC-003, REQ-ENG-009, REQ-BLOB-001, REQ-BLOB-002, REQ-BLOB-004; section 4 ports and "Local topology"; section 6 `adapters-aws` (endpoint overrides point S3, SQS and DynamoDB at the local containers); Q-012, Q-019, Q-200, Q-248

## Goal
`SPUR_RUNTIME=local` builds a complete adapter set against the Docker Compose stack. `packages/adapters-aws` gets an S3 `BlobStore` and an SQS `JobQueue` and `JobConsumer`, each configured with endpoint overrides so they talk to the local S3-compatible server and ElasticMQ, and each passing the shared port contract suites against those containers (REQ-ARC-003). The `local` set combines them with the DynamoDB tracking store (WP-010) on DynamoDB Local, the OpenSearch `SearchIndex` (WP-011), and the local adapters that need no AWS SDK (env-file secrets, `node-cron` schedules, clock, mailer, token verifier, QuickJS scripts). WP-604 later proves the same adapters against real AWS.

This package is independent of the stage packages and can be built at any point before WP-310.

## Inputs
- Section 4 ports (`BlobStore`, `JobQueue`, `JobConsumer`, `AdapterSet`), local topology; section 6; section 7 REQ-BLOB-001, 002, 004.
- `packages/ports/contract` suites for blob and queue (and the existing tracking and search suites).
- `packages/adapters-local/src/create-adapters.ts`: today `local` throws, listing the missing adapters for WP-313. AWS SDK imports may not move into `adapters-local` (AGENTS.md), so the `local` set is built in `adapters-aws` and `createAdapters('local')` either delegates to it through an injected factory or keeps throwing with a pointer to the new entry; the API (`apps/api/src/wiring.ts`) and the worker switch to the new entry in WP-310. Choose one, document it, and keep `memory` unchanged.
- WP-518 / Q-200: `presignPutHeaders(meta)` from `packages/domain`; the S3 adapter signs exactly these headers (CR-025).
- Q-019 (pending): invalid caller input uses `CONFIG_INVALID`, as the contract suites pin.
- Q-012: the S3 container (versitygw in `docker/compose.yaml`) supports presigned GET and PUT, ranged GET and user metadata.
- Q-248: tracking store clients must time out well before the script runtime's 10 s host-read bound; the local DynamoDB client gets explicit request timeouts.
- ADR-003 and ADR-011: AWS SDK for JavaScript v3 (`@aws-sdk/client-s3` is already a dependency; `@aws-sdk/client-sqs` and `@aws-sdk/s3-request-presigner` are the same SDK family and must pass the license gate).

## Deliverables
- `S3BlobStore`: write-once `put` (conditional on absence; a second put is `CONFLICT`), SHA-256 computed while streaming and stored in metadata with tenant id and artifact id, `get` with optional byte range that verifies the hash on full reads and checks the range against the object, `presignGet`, `presignPut` with the WP-518 headers, `delete`. Endpoint, region, bucket and path-style addressing from Zod-validated environment.
- `SqsJobQueue`: validates every job with the domain schema, sends in batches of at most 10 (`SendMessageBatch`), honours `delaySeconds` 0 to 900, maps queue names to queue URLs from environment.
- `SqsJobConsumer`: long-polls each queue, hands batches of up to 10 to the handler, deletes succeeded messages, leaves failed ones for redelivery (partial batch semantics), exposes `receiveCount`, and stops gracefully waiting for in-flight batches.
- `createLocalStackAdapters(env)`: the `local` `AdapterSet` with DynamoDB tracking (with request timeouts) and OpenSearch search; bootstraps the table, bucket and queues when absent (dev only).
- README section listing the environment variables and their compose defaults.

## Acceptance criteria
- [ ] AC1 `S3BlobStore` passes the BlobStore contract suite against the local S3 container (section 18 minimum, REQ-ARC-003).
- [ ] AC2 `SqsJobQueue` and `SqsJobConsumer` pass the JobQueue contract suite against ElasticMQ, including batches of 10, delays and redelivery of failed messages (section 18 minimum, REQ-ENG-009).
- [ ] AC3 A second `put` to the same key fails with `CONFLICT`; a ranged read of a chunk record returns exactly those bytes; a corrupted object fails its read with `INTERNAL` (REQ-BLOB-001, 002, 004).
- [ ] AC4 A presigned PUT made with `meta` only accepts an upload that sends the `presignPutHeaders` headers, and the stored filename metadata is percent-encoded (Q-200, CR-025).
- [ ] AC5 `SPUR_RUNTIME=local` builds every port of the `AdapterSet` against the compose stack; with a service down, start fails naming it (REQ-ARC-002).
- [ ] AC6 The DynamoDB client used by the local set times out a hung request within its configured timeout, below 10 s, and the call rejects (Q-248).
- [ ] AC7 No AWS SDK import outside `packages/adapters-aws` (lint boundary, REQ-ARC-001).

## Test plan
- Contract suites run in `packages/adapters-aws/test/int/` against the compose containers in the CI integration job; unit tests for configuration parsing and error mapping with mocked clients.

## Out of scope
- Real AWS accounts, IAM and KMS (WP-604). EventBridge Scheduler, Secrets Manager, SES and Cognito adapters (WP-604).
- Holdout scenarios and `tools/holdout-runner` (see Q-253).

## Size
About 1,300 lines with tests.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
