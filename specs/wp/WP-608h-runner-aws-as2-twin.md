# WP-608h: Holdout runner on `aws`: the `as2` twin through Transfer Family
Phase: P6 · Packages: tools/holdout-runner (`src/aws/` as2 driver, config, README, tests); packages/adapters-aws (a small Transfer Family helper for the twin: start a partner transfer, create and delete an agreement; tests) · Depends on: WP-608g, WP-608f, WP-608d, WP-407
Requirements: section 17 "Holdout scenarios" and "Phase gates" (G6); REQ-CH-010, REQ-ACK-005; REQ-SEC-001, REQ-SEC-011; CR-037 section 6; CR-065 sections 1 (`as2` tokens) and 3 (`as2`); Q-690, Q-884

> CR-065 was approved on 2026-12-27. This package applies its section 1 for the `as2` tokens
> (`{twin.connectorId}`, `{twin.serverId}`, `{twin.agreementId}`) and section 3 for `as2`. Q-884
> was answered the same day with its proposed reading (human-provisioned partner side, per-scenario
> agreements made by the runner with the operator's credentials).

## Goal
On `--target aws`, a scenario's `as2` channels run against an AS2 partner twin in Transfer Family
on staging. An inbound drop is put in the twin's staging prefix and sent by the partner connector
to Spur's AS2 server, which writes it into the channel's inbox through an agreement the runner
makes for the scenario's channel before the first step and deletes when the scenario ends. An
outbound read lists what the partner twin's AS2 server stored for this scenario. The AWS calls go
through `@spur/adapters-aws` only. It is proven offline with fakes and the local stand-in; nothing
deploys.

## Inputs
- `packages/adapters-aws/src/as2-transfer-transport.ts` (Transfer Family client use, error
  classification), `s3-channel-client.ts`.
- `packages/channels/src/as2/` (settings: `connectorId`, `serverId`, `agreementId`, the inbox
  layout `t/<tenantId>/inbox/<channelId>/`); `infra/cdk/src/stacks/inbound-stack.ts` (the inbox
  access role agreements use).
- WP-608f (tokens, config twin section, clean-up hook), WP-608g (operator S3 client, prefix guard).
- `src/local/twins/as2.ts` (the local stub driver, as the shape to follow).

## Deliverables
1. **Adapter helper** (`packages/adapters-aws`, new module exported from the index): start a file
   transfer on a given connector for given S3 paths; create an agreement on a server (local and
   partner profiles, base directory, access role) and delete it. Errors classified as the
   transport does; no message text reaches the caller's symptom.
2. **Config** `twins.as2`: `region`, `serverId` (Spur's server), `partnerConnectorId` (partner to
   Spur), `spurConnectorId` (Spur to partner, the `{twin.connectorId}` value), the local and
   partner profile ids for the agreement, the inbox access role ARN, `dropBucket` and
   `receivedBucket` with prefixes. Production-guarded; no secret.
3. **Driver** (`src/aws/`): setup makes the scenario's agreement (its id is `{twin.agreementId}`,
   named with the scenario token) before bindings are applied; drop puts the file under the drop
   prefix and starts the partner transfer; outbound reads list the received prefix for this
   scenario's files (by the scenario's connector-side folder, as the partner server's agreement
   stores them), without MDN or manifest files; clean-up deletes the agreement and the scenario's
   keys in both buckets. Registered with the WP-608f clean-up so it runs on pass, fail and
   interrupt.
4. **Capability table**: `as2` is available on `aws` when `twins.as2` is configured; otherwise
   `channel <code>: the aws target has no twin for type as2`, as today.
5. **README**: the `as2` twin, what to provision (Q-884) and the operator permissions. The builder
   adds the provisioning precondition to G6-09; this planner leaves the runbook to the builder.

## Acceptance criteria
- [ ] AC1 Unit (fake Transfer client, memory S3): a drop puts one object under the scenario's drop
  prefix and starts one transfer on the partner connector with that path; setup creates one
  agreement whose base directory is the channel's inbox prefix of the scenario's tenant; clean-up
  deletes it on pass, fail and interrupt (REQ-CH-010, Q-884).
- [ ] AC2 Unit: outbound reads return only files under this scenario's received prefix, never MDN
  or manifest files, and never another scenario's.
- [ ] AC3 Integration (stand-in): a fixture scenario written by the test, outside the checkout,
  with an inbound and an outbound `as2` channel bound through `{twin.serverId}`,
  `{twin.agreementId}` and `{twin.connectorId}` passes on `--target aws`, with the fake partner
  transfer writing into the stand-in's AS2 stub inbox and the stand-in worker's stub outbox read as
  the received prefix.
- [ ] AC4 Adapter tests: errors are classified as `as2-transfer-transport.ts` classifies them, and
  the helper is the only new AWS SDK use (no AWS SDK import in `tools/holdout-runner`, AGENTS.md).
- [ ] AC5 Holdout hygiene: no connector, agreement or profile id, bucket key, or object content in
  the printed or JSON report; the runner still refuses a scenario path inside its checkout
  (section 17, REQ-SEC-001).
- [ ] AC6 `check` lists an `as2` scenario as not runnable when `twins.as2` is absent, and as
  runnable when present; no CI job runs the `aws` target against AWS (Q-690).

## Test plan
- Unit tests in `packages/adapters-aws` with a mocked Transfer client; runner unit tests with a fake
  helper and memory S3; the AC3 integration test on the compose stack.

## Out of scope
- Provisioning the partner side, profiles or certificates (Q-884, human step). MDN faults on `aws`
  (stay local only, CR-065 section 2). Any CDK change. Editing `specs/holdout-format.md`.
  Reading holdout scenarios.

## Size
About 700 to 900 changed lines with tests.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
