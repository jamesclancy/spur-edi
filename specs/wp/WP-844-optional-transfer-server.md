# WP-844: Optional Transfer Family server, off in the test environment
Phase: P8 · Packages: infra/cdk (config schema and committed configs, inbound, workers and observability stacks, tests), packages/adapters-aws (environment schema), packages/channels (`as2` registration without Transfer Family, adapter `unavailable` field), apps/api (channel registry and wiring, channel input check), apps/worker (`aws` channel registry), docs/runbooks/deploy.md, docs/guide/channels · Depends on: WP-602c, WP-604b
Requirements: section 4 (Inbound edge: Transfer Family SFTP and AS2); section 11 rows `sftp-server` and `as2`; REQ-CH-005, REQ-CH-010, NFR-10; spec owner request of 2027-01-01 (below)

## Request
The spec owner, 2027-01-01: cut the AWS cost of the `test` environment by turning off the
Transfer Family server there, both SFTP and AS2. A Transfer Family server is billed per protocol
per hour whether or not anything connects, and its Elastic IPs are billed too. Staging and prod
keep the server.

## Goal
`inbound.transfer` in the CDK environment config is optional. When it is absent, the inbound stack
creates no Transfer Family server, security group, Elastic IPs, logging or access role, AS2 event
rule or Transfer outputs; the workers stack grants no AS2 connector actions; the observability
stack watches no Transfer rule; and no function gets the Transfer environment value. The committed
`test` config leaves it out; `staging` and `prod` are unchanged. The application learns whether
Transfer Family exists from `SPUR_TRANSFER_ENABLED`, which CDK sets to `true` only when the server
is configured. Without it, under runtime `aws`, saving an `as2` channel is refused with
CONFIG_INVALID and a message that names the reason, and testing or sending on an existing `as2`
channel fails the same way without calling Transfer Family. `sftp-server` has no adapter in this
release and is already refused as an unknown type, so nothing changes for it.

## Inputs
- WP-602c inbound stack (`infra/cdk/src/stacks/inbound-stack.ts`) and its assertion tests.
- WP-604b `aws` adapter environment (`packages/adapters-aws/src/aws-adapters.ts`), the API's and the
  worker's `aws` channel registries (Q-666).
- `packages/channels/src/as2` and the channel registry; `apps/api/src/sources/channels.ts`
  (`channelInputErrors`); the console's `SchemaForm`, which shows an error for a field outside the
  form as a form-level alert, and the test result line `<code>: <message>`.

## Deliverables
1. `infra/cdk/src/config/schema.ts`: `inbound.transfer` optional; absent means no server. The
   block's own rules (protocols at least one and distinct, security policy, ingress CIDRs) apply
   when it is present.
2. `infra/cdk/src/config/test.ts`: no `transfer` block, with a comment saying why.
3. Inbound stack: the Transfer Family resources, the AS2 event rule and the Transfer outputs only
   when the block is present. Workers stack: `grantAs2Send` and `SPUR_TRANSFER_ENABLED=true` only
   when present. Observability stack: the AS2 rule's term in `eventbridge-delivery-failed` only
   when present.
4. `SPUR_TRANSFER_ENABLED` (boolean, default false) in the `aws` adapter and channel environment.
5. `packages/channels`: an optional `unavailable` reason on channel adapters, and
   `registerAs2Channel` accepting `{ unavailable }`, which registers both directions with the same
   settings schemas but whose `test` and `send` throw CONFIG_INVALID with that reason.
6. API: `apiChannelClients('aws', …)` and the worker's `buildAwsChannelRegistry` register `as2`
   unavailable when Transfer Family is off; `channelInputErrors` refuses a type that is unavailable
   with its reason on `input.type`.
7. docs/runbooks/deploy.md: the setting, its effect and the cost reason. Guide pages that say AS2 or
   SFTP push is always there in AWS say it depends on the deployment.

## Acceptance criteria
- [ ] AC1 Config: the committed `test` config has no Transfer server; `staging` and `prod` still
  have SFTP and AS2; a config without `inbound.transfer` parses, and a present block keeps its
  rules (empty `protocols` refused).
- [ ] AC2 With Transfer off, the inbound template has no `AWS::Transfer::Server`, no
  `AWS::EC2::EIP`, no security group, no `spur-<env>-transfer-*` role, no `aws.transfer` rule and no
  Transfer output, and the stack still synths with its `inbox-object-created` rule and SES rule set.
- [ ] AC3 With Transfer on (staging, prod), the WP-602c Transfer assertions still pass unchanged.
- [ ] AC4 With Transfer off, no workers or API policy grants `transfer:*` and no function has
  `SPUR_TRANSFER_ENABLED`; with it on, the deliver function and the large task may
  `transfer:StartFileTransfer` and every function has `SPUR_TRANSFER_ENABLED=true`.
- [ ] AC5 With Transfer off, `eventbridge-delivery-failed` does not name the
  `transfer-as2-events` rule; with it on, it does.
- [ ] AC6 `SPUR_TRANSFER_ENABLED` parses as a boolean and defaults to false in the adapter and
  channel environments.
- [ ] AC7 API under `aws` without Transfer Family: saving an inbound or outbound `as2` channel
  returns CONFIG_INVALID on `input.type` with a message naming Transfer Family; testing an
  existing one answers `ok: false`, CONFIG_INVALID, with that message, and the Transfer client is
  never called. With Transfer Family on, the transport is `AwsAs2TransferTransport` as before.
- [ ] AC8 Worker under `aws` without Transfer Family: an outbound `as2` send and the channel test
  fail with CONFIG_INVALID and that message, and the Transfer client is never called.
- [ ] AC9 The deploy runbook documents the setting and its effect; the guide no longer says SFTP or
  AS2 push is always available in AWS.

## Test plan
- infra/cdk: config test; inbound, workers and observability assertion tests for both settings.
- packages/adapters-aws: environment schema tests.
- packages/channels: unavailable `as2` registration tests.
- apps/api: channel registry and `channelInputErrors` tests; apps/worker: `aws` registry tests.

## Out of scope
- Deploying, or any AWS call. Turning the server off in staging or prod.
- An `sftp-server` adapter. Hiding `as2` from the console's type list.
- Frozen contracts: none change.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
