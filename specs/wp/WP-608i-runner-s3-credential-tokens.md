# WP-608i: Holdout runner: `s3` credential tokens, and a bounded wait in the Ctrl-C test
Phase: P6 · Packages: tools/holdout-runner (`src/aws/config.ts`, `src/aws/target.ts`, `src/bindings.ts`, `src/format2.ts` secret rules, `src/capabilities.ts`, `src/local/twin-defaults.ts`, the `s3` twin's token values, README, tests including `test/aws-target.int.test.ts`); docs/runbooks (`g6-verification.md` G6-09, only if this package's wording must change) · Depends on: WP-608g, WP-608f
Requirements: section 17 "Holdout scenarios" and "Phase gates" (G6); REQ-SEC-001, REQ-SEC-011; REQ-CH-004, REQ-DB-006; `specs/holdout-format.md` "Twin values from the target", "Target config"; CR-065 section 1, section 5 and Amendment 1; Q-704, Q-884 (as corrected), Q-885, Q-886, Q-891

> CR-065 Amendment 1 was approved on 2026-12-27 and applied to `specs/holdout-format.md` the same
> day. This package implements it: the tokens `{twin.accessKeyId}` and `{twin.secretAccessKey}` in
> the secret fields of `s3` channels, their target config fields, scrubbing, production guard and
> local source. It also bounds a wait in WP-608f's AC6 Ctrl-C integration test, which has hung to
> its 180 s timeout on main CI twice.

## Goal
A set D scenario with an `s3` channel gives the channel its own credentials by token
(`secrets.<code>.accessKeyId: "{twin.accessKeyId}"`, `secrets.<code>.secretAccessKey:
"{twin.secretAccessKey}"`) and runs unchanged on `--target local` and `--target aws`. On `aws` the
values come from `twins.s3.accessKeyId` and `twins.s3.secretAccessKey` of the target config, each an
`{ env }` or `{ file }` reference resolved under WP-608f's rules, so staging's `s3` adapter, which
requires a channel's own credentials (Q-704), no longer fails such a channel with `CHANNEL_AUTH`. On
`local` they are the local S3 twin's test credentials. Neither value ever reaches a report or log.
Separately, the WP-608f AC6 Ctrl-C test fails within seconds, with the scenario's setup symptom,
when that setup fails, instead of hanging. Everything is proven offline against the local API as
the stand-in remote target, as WP-608f and WP-608g did; nothing deploys.

## Inputs
- WP-608f: `src/aws/secrets.ts` (`secretFrom`, `TwinSecret`), the `secretRef` schema and strict
  twin shapes in `src/aws/config.ts`, `TWIN_TOKEN_TYPES`, `FIELD`, `mergeTwinTokens`,
  `hasTokenValue` and `tokenValues` in `src/bindings.ts`, the `secrets` rule in `src/format2.ts`
  (with Q-891's `username` exception), the capability table (`src/capabilities.ts`), the report
  scrubber, `src/local/twin-defaults.ts` and its test against `docker/compose.yaml`.
- WP-608g: `twins.s3` (`bucketShape`, production-guarded), the `s3` driver's remote mode and its
  setup rule that a channel bound to another bucket fails naming the channel
  (`src/local/twins/s3.ts`, `awsTwinDrivers` in `src/aws/target.ts`), the WP-608g stand-in describe block of
  `test/aws-target.int.test.ts` (compose S3 server as the `s3` client factory).
- `packages/channels/src/s3/settings.ts` (`S3_SECRET_FIELDS`), `src/s3/adapter.ts` (half a pair is
  `CONFIG_INVALID`; `requireCredentials`). Read only.
- `test/aws-target.int.test.ts`, the test `WP-608f AC6 REQ-SEC-005 a scenario interrupted with
  Ctrl-C ...`: its `while (ready.length === 0) await ...setTimeout(r, 100)` loop never ends when the
  scenario fails before `open` returns, so the test waits for vitest's timeout.

## Deliverables
1. **Config** (`src/aws/config.ts`). `twins.s3` gains optional `accessKeyId` and `secretAccessKey`,
   each a `secretRef`; both or neither, else a usage error naming both fields (exit 2). A literal
   string in either is refused naming the field only, as for `password`. `archives` keeps the plain
   `bucketShape`; no other shape changes.
2. **Tokens** (`src/bindings.ts`). `{twin.accessKeyId}` and `{twin.secretAccessKey}` join
   `TWIN_TOKEN_TYPES` for `s3` only. `TwinValues` gains two `TwinSecret` fields and `TwinTokens`
   two resolved strings; `hasTokenValue` treats them as it treats `{twin.password}` (a value exists
   when the target has a reference for it). The aws `s3` twin values carry the two references.
3. **Placement rules** (`src/format2.ts`). In format 2, a `secrets` value may additionally be
   exactly `{twin.accessKeyId}` in field `accessKeyId`, or exactly `{twin.secretAccessKey}` in field
   `secretAccessKey`, of a channel whose type is `s3`; an `s3` channel's `secrets` that use one of
   the two use both. Either token anywhere else (`settings`, `prepare`, another secret field, mixed
   with text, a non-`s3` channel) and any token in format 1 `secrets` exit 2 naming the path and
   rule. The binding check refuses them as it refuses `{twin.password}`. Update the rule message to
   name the allowed forms; mark the code `CR-065 Amendment 1`.
4. **Resolution and production guard** (`src/aws/target.ts` or `src/aws/secrets.ts`). The two
   references are resolved only for a scenario whose `s3` channel uses the tokens, after the `s3`
   driver's bucket rule has passed for that channel, and before `create-tenant`. Each resolved
   value is registered with the scrubber at once. On `aws`, a resolved access key id that starts
   with `ASIA`, or equals the runner's `AWS_ACCESS_KEY_ID` when that is set, fails the scenario's
   setup before `create-tenant` with `twins.s3.accessKeyId: must be the twin principal's key, not
   temporary or the operator's`. The runner's own S3 calls keep the operator's credential chain.
5. **Capabilities and `check`** (`src/capabilities.ts`). A scenario using either token on a target
   with no value fails with `channel <code>: <token> has no value on target <t>`, from the same
   code in `run` and `check`; `check` reports a reference that does not resolve (existence only,
   Q-885) and does not apply the key id rules of deliverable 4.
6. **Local source** (`src/local/twin-defaults.ts`). The `s3` entry gives both tokens from
   `SPUR_AWS_ACCESS_KEY_ID` and `SPUR_AWS_SECRET_ACCESS_KEY` with the compose defaults
   (`devonlyaccesskey`, `dev-only-secret-key`); the existing compose comparison test covers them.
7. **Bounded wait in the Ctrl-C test** (`test/aws-target.int.test.ts`). The wait for `ready`
   races three things: `ready` filled (go on as today); `running` settling first (fail at once with
   a message that holds the run's report symptoms, so the setup failure that caused it is visible
   in CI); a deadline of at most 60 s (fail naming the deadline). The same applies to `await exited`
   with its own deadline of at most 30 s. A small helper in the test file is enough. Every existing
   assertion of the test stays, unchanged in meaning (exit 130, one tenant, one role key, both keys
   revoked, channels inactive). If the cause of the setup failure is found and lies in the test's
   own setup (for example a shared stand-in resource not yet ready), fix it in the test file; a
   cause in `src/` is reported as a follow-up, not fixed here.
8. **README** ("The aws target"): replace "which a scenario cannot name by token yet" with the two
   tokens, the `twins.s3` fields with an example that holds no secret, the key id rules, the local
   source, and the corrected provisioning (an IAM user limited to the twin bucket, no worker-role
   bucket policy, Q-884 as corrected). The runbook G6-09 already carries the provisioning step
   (planner, this package's plan PR); the builder changes it only if the implemented wording
   differs.

## Acceptance criteria
- [ ] AC1 Unit: with a target whose `s3` values hold both references (one `env`, one `file`), a
  format 2 channel binding with `secrets.<code>.accessKeyId: "{twin.accessKeyId}"` and
  `secretAccessKey: "{twin.secretAccessKey}"` resolves to the two values in the channel's secrets,
  and the same scenario on the local twin values resolves to the compose defaults, or to
  `SPUR_AWS_ACCESS_KEY_ID` and `SPUR_AWS_SECRET_ACCESS_KEY` when set (CR-065 Amendment 1, Q-886).
- [ ] AC2 Load rules, each exiting 2 naming the path and rule: either token in
  `channels.<code>.settings` or `prepare`; `{twin.accessKeyId}` in `secretAccessKey` or in any other
  field; a value mixing text and either token; either token in a non-`s3` channel's `secrets`; one
  of the two without the other in one `s3` channel; either token in format 1 `secrets`. Existing
  `{twin.password}` and Q-891 `username` cases still pass and fail as before.
- [ ] AC3 Config: a literal string in `twins.s3.accessKeyId` or `secretAccessKey`, a relative file
  path, or only one of the two exits 2 naming the field(s), never the value; a production bucket in
  `twins.s3` is still refused (Q-690).
- [ ] AC4 A scenario using `{twin.accessKeyId}` on an `aws` config whose `twins.s3` has no keys,
  or whose variable is unset or file is inside the checkout or the scenario root, fails its setup
  with the WP-608f message for that case, and the fake invoke records no `create-tenant` call;
  `check` on the same root lists the same scenario with the same reason and makes no network or AWS
  call (CR-065 section 4, Q-885).
- [ ] AC5 Production guard: on `aws`, a resolved access key id starting `ASIA`, or equal to the
  runner's `AWS_ACCESS_KEY_ID`, fails setup with `twins.s3.accessKeyId: must be the twin
  principal's key, not temporary or the operator's` and no `create-tenant` call; an `s3` channel
  bound to a bucket other than the twin bucket fails setup naming the channel, and neither key is
  resolved for it (a spy on the resolver records no call).
- [ ] AC6 Scrubbing: with distinctive key values, neither the printed report, the JSON report,
  stdout nor stderr of `run` and `check` holds either value, including when a fake S3 error text
  quotes the access key id and when the setup failure of AC5 occurs (REQ-SEC-001).
- [ ] AC7 Integration test (stand-in, compose S3 server): a fixture scenario written by the test in
  a temporary folder outside the checkout (not a holdout scenario), with an inbound and an outbound
  `s3` channel bound by `{twin.bucket}`, `{twin.region}`, a `{scenario}` prefix and the two key
  tokens, passes on `--target aws` with a config naming the S3 server's keys as one `env` and one
  `file` reference, and passes unchanged on `--target local`; the same scenario with a config whose
  secret access key reference holds a wrong value fails, with the channel's `CHANNEL_AUTH` visible
  through `expect.channels` or the symptom, which proves the channel signed with the twin keys and
  not the runtime's (Q-704).
- [ ] AC8 Ctrl-C test bounded: with a test-only fault that makes the scenario's setup fail before
  `open` returns (for example a fake invoke that throws), the bounded wait of deliverable 7 fails
  in under 60 s with a message holding the run's setup symptom; checked once by hand or by a unit
  test of the helper, and stated in the PR. The real AC6 test still passes with all its assertions
  on the stand-in.
- [ ] AC9 No CI job runs the `aws` target against AWS; the local target's existing tests and the
  WP-608f and WP-608g tests pass unchanged except for the deliberate rule message change of
  deliverable 3 (Q-690).

## Test plan
- Unit: config fields and refusals; token rules and placement; resolution with `env` and `file`;
  key id guard; scrubber with quoting error texts; capability reasons in `run` and `check`; local
  defaults against the compose file; the bounded-wait helper (settles first, deadline, ready).
- Integration: extend the WP-608g describe block of `test/aws-target.int.test.ts` with AC7; change
  the WP-608f AC6 test for deliverable 7 only.

## Out of scope
- Any product change: the `s3` adapter, `requireCredentials`, settings or secret field names,
  assumed roles per channel (Q-704's P7 item).
- Signing the runner's own drops and reads with the twin keys instead of the operator's.
- Creating the IAM user or the twin bucket (a human step in G6-09); any CDK or deploy.
- Fixing a product cause of the Ctrl-C flake found while bounding the wait (a follow-up).
- Editing `specs/holdout-format.md` (already applied). Reading holdout scenarios.

## Size
About 600 to 800 changed lines with tests (about 400 of them tests). No regenerated manifest: no
new runner document.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
