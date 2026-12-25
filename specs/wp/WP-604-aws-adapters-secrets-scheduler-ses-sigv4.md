# WP-604: AWS adapters: Secrets Manager, EventBridge Scheduler, SES, SigV4 OpenSearch, retention tags
Phase: P6 · Packages: packages/adapters-aws · Depends on: WP-003, WP-010, WP-011, WP-313, WP-518
Requirements: REQ-ARC-001, REQ-ARC-003, REQ-SEC-003, REQ-SEC-004, REQ-DB-006, REQ-BLOB-002, REQ-BLOB-003, REQ-CON-003, REQ-CON-004, REQ-CON-008; section 4 "Ports" (`SecretStore`, `ScheduleStore`, `Mailer`, `SearchIndex`); section 6 `adapters-aws`; Q-019, Q-073, Q-260, Q-289, Q-690, Q-697, Q-703

## Goal
`packages/adapters-aws` has the AWS adapters the `aws` runtime still lacks: a Secrets Manager
`SecretStore`, an EventBridge Scheduler `ScheduleStore` whose schedules send the poll job to the
`ingest` queue, an SES `Mailer`, and SigV4 signing for the OpenSearch transport so the managed
domain accepts it. The S3 `BlobStore` tags objects with their retention class (Q-703). Each new
adapter passes its shared port contract suite offline against the moto server container (Q-697),
and an opt-in command runs the same suites against a real account when a human provides one (Q-690).

## Inputs
- Frozen ports in `packages/ports/src` (`secrets.ts`, `schedule.ts`, `mail.ts`, `search.ts`, `blob.ts`) and the contract suites in `packages/ports/contract/`.
- Existing adapters: `s3-blob-store.ts` (`presignPutHeaders`, Q-260 staged uploads), `sqs-queue.ts`, `search-opensearch.ts` (`openSearchTransport`, unsigned today), `aws-errors.ts` (Q-019 classification), `local-stack.ts` (timeouts and client options).
- `packages/adapters-local` `CronScheduleStore` (the behaviour the Scheduler adapter must match: cron, IANA timezone, replace on upsert, unknown remove is a no-op).
- Q-703 (retention class tags), Q-697 (moto server via Testcontainers; hand-written client fakes for request shapes).

## Deliverables
1. **`SecretsManagerSecretStore`**: `put(ref, value)` creates or updates a secret under the configured prefix (`spur/<env>/channels/`), KMS key from config, returns the ref; `get(ref)` returns the parsed JSON object and throws `NOT_FOUND` for an unknown ref and `CONFIG_INVALID` for a ref outside the prefix; values never appear in errors or logs (REQ-SEC-003, REQ-DB-006).
2. **`EventBridgeScheduleStore`**: `upsert(id, cron, timezone, target)` creates or updates a schedule in the configured group whose target is the `ingest` queue with the job JSON as input and the configured role; converts the five-field cron the engine uses into the Scheduler `cron()` form and refuses one it cannot express with `CONFIG_INVALID`; ids are mapped to valid schedule names deterministically; `remove` of an unknown id is a no-op.
3. **`SesMailer`**: sends a `MailMessage` (attachments included, as a raw MIME message built without a new dependency, or with `nodemailer`'s MIME builder which ADR-011 already allows) from the configured sender; refuses an empty recipient list with `CONFIG_INVALID`.
4. **SigV4 OpenSearch transport**: `openSearchTransport(node, { sigv4: { region, service: 'es' } })` signs requests with the default credential chain (`@opensearch-project/opensearch/aws` signer and `@aws-sdk/credential-providers`, both allowed here; license gate must pass); unsigned remains the default for the local container.
5. **Retention tags**: `S3BlobStore` takes an option to tag objects at `put` with `spur-retention=<class>` derived from the key (`payload` for `in/`, `proc/`, `out/`, `inbox/`; `archive`; `staging` for `uploads/`; none for `config/`, `bundles/`, `tests/`), and signs the tag header into presigned PUTs for staged uploads (Q-703, Q-073). Off by default, so the local stack is unchanged.
6. **Contract runs**: `test:int` runs the `SecretStore`, `ScheduleStore` and `Mailer` contract suites against a pinned `motoserver/moto` container (Q-697); `test:aws` runs every AWS adapter's suite (including S3, SQS, DynamoDB and OpenSearch) against real resources named by `SPUR_AWS_TEST_*` variables and exits 0 with a skip message when `SPUR_AWS_TEST_ACCOUNT` is unset; no CI workflow calls `test:aws` (Q-690).
7. Errors classified as in Q-019: caller input errors not retryable, throttling and 5xx retryable, access denied `CHANNEL_AUTH` only where a channel is concerned, otherwise `INTERNAL` with a safe message.

## Acceptance criteria
- [ ] AC1 `SecretsManagerSecretStore` passes the `SecretStore` contract suite against moto: put then get returns the value, put again replaces it, unknown ref is `NOT_FOUND` (REQ-ARC-003, Q-697).
- [ ] AC2 A ref outside the configured prefix is refused with `CONFIG_INVALID`, and no error message or log line contains a secret value (REQ-SEC-003, REQ-CON-008).
- [ ] AC3 `EventBridgeScheduleStore` passes the `ScheduleStore` contract suite against moto: upsert creates, upsert again replaces, remove deletes, remove of an unknown id is a no-op (REQ-ARC-003).
- [ ] AC4 Unit test: a schedule's target is the configured `ingest` queue ARN with the job JSON as input, the configured role, and the IANA timezone; every cron the engine's schedule tests use converts to the Scheduler form, and an inexpressible cron is `CONFIG_INVALID` (Q-289).
- [ ] AC5 `SesMailer` passes the `Mailer` contract suite against moto, including an attachment, and an empty recipient list is `CONFIG_INVALID` (REQ-ARC-003).
- [ ] AC6 Unit test: with `sigv4` set, every OpenSearch request carries a SigV4 `Authorization` header for service `es` and the configured region; without it, requests are unsigned (ADR-005).
- [ ] AC7 With retention tagging on, a `put` under each key class carries the expected `spur-retention` tag (none for `config/`, `bundles/`, `tests/`), and a presigned staged upload is signed with the `staging` tag header; with it off, nothing changes and the existing S3 contract suite passes unchanged (Q-703, Q-073, REQ-BLOB-002).
- [ ] AC8 `pnpm --filter @spur/adapters-aws test:aws` without `SPUR_AWS_TEST_ACCOUNT` exits 0 and prints that it skipped; no workflow under `.github/workflows` runs it (Q-690).
- [ ] AC9 The new dependencies pass the license gate and osv-scanner, and AWS SDK imports stay inside `packages/adapters-aws` (AGENTS.md, REQ-ARC-001).
- [ ] AC10 Section 18 minimum "port contract suites pass against real AWS in test account": `test:aws` runs every AWS adapter's contract suite when a human provides `SPUR_AWS_TEST_*`; that run is a G6 checklist step (Q-690).

## Test plan
- Contract suites from `packages/ports/contract` wired to each adapter under `test:int` with Testcontainers (moto).
- Unit tests with hand-written client fakes for cron conversion, schedule naming, error classification, SigV4 headers and retention tags.

## Out of scope
- Building the `aws` adapter set and wiring it into the API, worker, housekeeping and indexer (WP-604b). Firehose (WP-609). Cognito (no adapter: generic OIDC, ADR-010).
- Running against a real account in CI (Q-690). Frozen port changes: write a CR and stop.

## Size
About 1,000 to 1,400 changed lines with tests.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
