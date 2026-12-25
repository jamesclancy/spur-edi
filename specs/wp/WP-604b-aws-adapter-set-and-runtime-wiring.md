# WP-604b: The `aws` adapter set and its wiring into the API, worker, housekeeping and indexer
Phase: P6 · Packages: packages/adapters-aws, packages/adapters-local (`create-adapters.ts` message only), packages/channels (`s3` client choice under `aws`), apps/api (`wiring.ts`, `channel-registry.ts`), apps/worker (`src/lambda/container.ts`, `src/worker.ts`), apps/indexer (`src/lambda.ts`) · Depends on: WP-604, WP-531, WP-539, WP-402, WP-407, WP-012
Requirements: REQ-ARC-002, REQ-ARC-003, REQ-ARC-006, REQ-SEC-001, REQ-SEC-003, REQ-SEC-011, REQ-SEC-012, REQ-CH-005, REQ-CH-013, REQ-CON-003; section 4 "Ports" (`SPUR_RUNTIME=aws|local|memory`); P6 note 6; Q-666, Q-692, Q-703, Q-704

## Goal
`SPUR_RUNTIME=aws` builds a complete adapter set: S3 `BlobStore` with retention tags, SQS
`JobQueue`, DynamoDB `TrackingStore`, signed OpenSearch `SearchIndex`, `BlobConfigSnapshots`,
Secrets Manager, EventBridge Scheduler, SES, the generic OIDC token verifier, the system clock and the
QuickJS runtime, configured from one validated environment schema with no endpoint overrides. The
API, the worker Lambda entries, housekeeping and the indexer build from it. The `aws` worker channel
registry registers every v1 channel type with the destination policy built by
`destinationPolicyFor('aws', allowedNetworks)` and the same `SPUR_CHANNEL_ALLOWED_NETWORKS` as the API
(P6 note 6). `s3` channels under `aws` use only their own credentials and never the deployment's own
buckets (Q-704). A database URL helper reads credentials from Secrets Manager (Q-692).

## Inputs
- WP-604 adapters; existing `S3BlobStore`, `SqsJobQueue`, `createDynamoTrackingStore`, `OpenSearchIndex`, `createLocalStackAdapters` (the `local` set to mirror), `createAwsS3ClientFactory`, `AwsAs2TransferTransport`.
- `packages/adapters-local/src/create-adapters.ts` (`aws` throws "WP-604"), `token-oidc.ts`.
- `apps/api/src/wiring.ts` (`createAdapters`, `apiChannelClients`, `destinationPolicyFor`, `scheduleSyncFor`), `apps/api/src/channel-registry.ts` (WP-539 left the `aws` options for this package), `apps/worker/src/lambda/container.ts` (registers no channel types; its comment names this package), `apps/worker/src/local/channels.ts` (`buildLocalChannelRegistry`), `apps/indexer/src/lambda.ts` (unsigned client).
- WP-531 deliverable 4 and P6 note 6; Q-666; Q-704.

## Deliverables
1. **`awsAdapterEnvSchema`** and `createAwsAdapters(env, options)` in `packages/adapters-aws`: region, bucket, retention tagging on, queue URLs, table name, OpenSearch endpoint (signed), channel secret prefix and KMS key, schedule group, scheduler role and `ingest` queue ARN, SES sender, OIDC settings; validated with Zod, problems reported by path only. No access keys and no endpoints: the default credential chain and AWS endpoints only.
2. **`databaseUrlFromSecret(secretArn, host, options)`**: reads the secret once per container, builds a `postgres://` URL with `sslmode=verify-full`, caches it in memory; never logs it (Q-692).
3. **Runtime selection**: the API and worker builds call `createAwsAdapters` when `SPUR_RUNTIME=aws` (the `createAdapters` message in `adapters-local` points there, as it already does for `local`).
4. **`aws` channel registry**: one builder in `apps/worker` used by the Lambda container, registering `s3`, `sftp`, `ftp`, `ftps`, `http-out`, `smtp`, `imap`, `pop3`, `ses-in` and `as2` (with `AwsAs2TransferTransport`), not `localdir`, with `destinationPolicyFor('aws', SPUR_CHANNEL_ALLOWED_NETWORKS)`. The API's `aws` registry uses the same client choices (Q-666) and the same policy.
5. **`s3` under `aws`** (Q-704, `// SPEC-Q-704`): the client factory under `aws` requires the channel's credentials and fails with `CHANNEL_AUTH` ("this channel needs credentials") without them; bucket names in the deployment's own bucket list (from the environment) are refused as `CONFIG_INVALID` on save and `CHANNEL_UNREACHABLE` at connect; inbox reads for pushed files use the role and never a tenant's settings.
6. **Indexer**: `apps/indexer/src/lambda.ts` uses the signed transport under `aws`.
7. `aws`-runtime tests use fake clients or the moto container; nothing calls AWS.

## Acceptance criteria
- [ ] AC1 `createAwsAdapters` with a valid environment returns every port of `AdapterSet`; a missing or malformed variable throws `CONFIG_INVALID` listing paths and never values (REQ-ARC-002, REQ-CON-003).
- [ ] AC2 Unit test: no client in the `aws` set is built with an endpoint override or static credentials (section 4).
- [ ] AC3 The `aws` set's S3 blob store has retention tagging on and its search index signs requests (Q-703, WP-604).
- [ ] AC4 Unit test: the worker Lambda container under `aws` registers every listed type and not `localdir`, and a delivery to a channel whose host resolves to a private address is refused with `CHANNEL_UNREACHABLE` by the destination policy (REQ-SEC-012, P6 note 6).
- [ ] AC5 Unit test: the API and worker under `aws` build their destination policies from the same `SPUR_CHANNEL_ALLOWED_NETWORKS`, and an address in that list is allowed in both (REQ-SEC-012, CR-038 open point 2).
- [ ] AC6 Under `aws`, `testChannel`, poll and send on an `s3` channel without credentials fail with `CHANNEL_AUTH` and never use the function role; a channel naming one of the deployment's own buckets is refused on save with `CONFIG_INVALID` and at connect with `CHANNEL_UNREACHABLE`; under `local` and `memory` nothing changes (Q-704, REQ-SEC-001, REQ-CH-013).
- [ ] AC7 Unit test: `databaseUrlFromSecret` builds a verified-TLS URL that `connectionConfigFor('aws', …)` accepts, reads the secret once across calls, and no log line contains the password (Q-692, REQ-SEC-004).
- [ ] AC8 The API's `aws` build passes `createAwsS3ClientFactory()` without an endpoint override and `AwsAs2TransferTransport` to `apiChannelRegistry` (Q-666).
- [ ] AC9 The indexer Lambda under `aws` builds a signed transport (unit test with a fake signer).
- [ ] AC10 The existing `local` and `memory` suites pass unchanged.

## Test plan
- Unit tests in `packages/adapters-aws` (set building, env schema, URL helper), `apps/worker` (registry and policy), `apps/api` (wiring under `aws` with fakes), `apps/indexer` (signed transport), `packages/channels` (the `s3` credential rule).
- One `test:int` case building the `aws` set against moto and the compose containers with endpoints injected only by the test harness, not by the schema.

## Out of scope
- CDK (WP-602 and later). Changing channel settings schemas beyond refusing the deployment's own buckets under `aws`. Assumed roles for `s3` channels (Q-704, P7).
- Real-account runs (Q-690). Frozen contract changes: write a CR and stop.

## Size
About 900 to 1,300 changed lines with tests.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
