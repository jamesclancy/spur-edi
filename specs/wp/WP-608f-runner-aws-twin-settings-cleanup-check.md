# WP-608f: Holdout runner on `aws`: twin settings from the target config, tenant clean-up, offline check
Phase: P6 · Packages: tools/holdout-runner (`src/aws/`, `src/bindings.ts`, `src/format2.ts` token rules, twin drivers' token values, a new capability table, the CLI `check` command, `documents.ts` and `persisted-documents.json`, README, tests); docs/runbooks (`g6-verification.md` G6-09, by the builder) · Depends on: WP-608d, WP-608c
Requirements: section 17 "Holdout scenarios" (set D on AWS staging; failures by scenario name and symptom only) and "Phase gates" (G6); REQ-SEC-001, REQ-SEC-005, REQ-CH-004, REQ-DB-006; REQ-API-006; `specs/holdout-format.md` "Running", "Report"; CR-037 sections 5 and 6; CR-065 sections 1, 4 and 5; Q-520, Q-690, Q-698, Q-833, Q-867, Q-881, Q-883, Q-885, Q-886

> CR-065 was approved on 2026-12-27. This package applies its sections 1 (twin tokens and
> `{twin.password}` in `secrets`), 4 ("Running": the offline check and clean-up on `aws`) and 5
> (the target config's twin section and secret references). Q-881, Q-883, Q-885 and Q-886 were
> answered the same day with their proposed readings, which the deliverables below follow.

## Goal
A set D scenario names its twins' host, port, user name, password, host-key pins and CA by token
(`{twin.host}`, `{twin.port}`, `{twin.user}`, `{twin.hostKeys}`, `{twin.ca}`, and
`{twin.password}` in `secrets`) for `sftp`, `ftp`, `ftps`, `smtp`, `imap` and `pop3`, and runs
unchanged on `--target local` and `--target aws`. On `aws` the values come from the target config,
and secrets from environment variables or files the config points at, never from the scenario
folder and never into a report or log. When a scenario ends on `aws`, pass, fail or interrupted,
its tenant is closed down: every channel inactive, so nothing keeps polling, and its API keys
revoked. `spur-holdout check` lists, by scenario id and reason only, which scenarios the chosen
target cannot run, without running anything. Everything is proven offline against the local API
as the stand-in remote target, as WP-608d did; nothing deploys.

## Inputs
- WP-608d: `src/aws/config.ts` (strict config, production guard), `src/aws/target.ts`
  (`awsTwinDrivers`, `createAwsTarget`), `src/aws/tenant.ts`, `test/aws-target.int.test.ts` (the
  stand-in: local API, local `create-tenant`, compose twins).
- WP-314g: `src/bindings.ts` (`TWIN_TOKEN_TYPES`, `replaceTokens`, `tokenValues`), `bindChannels`
  in `src/local/target.ts`, binding validation in `src/format2.ts`.
- Twin drivers in `src/local/twins/` (`tokens()` of sftp, ftp, s3, http-out), `src/local/env.ts`.
- `src/features.ts` (`FEATURES`, `unsupported`), the per-step target refusals in `src/steps.ts`,
  the tenant-settings refusal in `src/runner.ts`, `src/cli.ts`.
- WP-608c: the staging API loads `tools/holdout-runner/persisted-documents.json` on non-prod only.
- `docker/compose.yaml` (twin accounts and ports), `docker/sftp/`, `docker/mail-tls/` (Q-886).
- GraphQL (frozen, read only): `upsertChannel(input: ChannelInput!)` with `active`, `apiKeys`,
  `revokeApiKey(id)`.

## Deliverables
1. **Target config, twin section** (`src/aws/config.ts`). Each of `twins.sftp`, `ftp`, `ftps`,
   `smtp` and `mailbox` (for `imap` and `pop3`) may give `host`, `port`, optional `runnerHost` and
   `runnerPort` (Q-881), `username`, `password` as a secret reference, `hostKeys` (sftp: SHA-256
   fingerprints, as `packages/channels` `hostKeyFingerprintSchema`), `caCertificate` (PEM, a public
   value) where the type uses one, keeping the WP-608d fields. A secret reference is exactly
   `{ env: <NAME> }` or `{ file: <absolute path> }`; a literal string where a secret goes, or any
   other secret-named key, is refused naming the field only. The production guard covers every
   new host. Every object stays strict.
2. **Secret resolution** (new `src/aws/secrets.ts`). Resolves a reference when a scenario needs it:
   the variable must be set and not empty; the file must be outside the runner's checkout and
   outside the scenario root (the same `scenarioRoot` rule as `paths.ts`), a regular file, at most
   64 KiB, read as UTF-8 with one trailing newline removed. A failure names the field and the
   variable name or "the file", never a value or path contents. Resolved values are held in memory
   for the scenario only and registered with a report scrubber (deliverable 6).
3. **Tokens** (`src/bindings.ts`, `src/format2.ts`). The CR-065 section 1 tokens and types; tokens
   accepted in `secrets.<code>.<field>` in format 2, where the value must be exactly
   `{twin.password}`; `{twin.password}` refused anywhere else; `{twin.hostKeys}` only as the whole
   value of `hostKeys`, replaced by a list. Load-time errors exit 2 naming the path and rule.
4. **Token values per target.** On `aws`, the twin driver of each type returns values from its
   config entry (host and port falling back to the bundle's, Q-520); on `local`, from the compose
   stack's values in one module (`src/local/twin-defaults.ts`, Q-886). A token without a value
   fails setup before the tenant is made: `channel <code>: <token> has no value on target <t>`.
   The runner's own drivers connect to `runnerHost`/`runnerPort` when given.
5. **Clean-up on `aws`** (new `src/aws/cleanup.ts`, called from the session's `close`). Order:
   deactivate every channel of the tenant with `upsertChannel` (`active: false`, its other fields
   as read), then the existing twin clean-up, then revoke every API key of the tenant (`apiKeys`,
   `revokeApiKey`), role keys first and the admin key last. Runs on pass, fail, setup failure
   after the tenant exists, and Ctrl-C (`closeOnInterrupt`). Each call is retried once; what
   remains goes to the report (Q-883). New fixed operations go into `documents.ts` and
   `persisted-documents.json` (`manifest:update`). The local target is unchanged.
6. **Report scrubber.** Before a symptom, clean-up line or usage error is printed or written, every
   resolved secret value and API key of the run is replaced with `(secret)`. This is a second
   guard; no code path is meant to put a value there.
7. **Capability table** (new `src/capabilities.ts`). One function returns, for a loaded scenario,
   a target kind and a config, the reasons the target cannot run it: unsupported features
   (`unsupported`), steps and expectations the target does not offer (moving the `aws` refusals of
   `steps.ts` and `runner.ts` here, wording unchanged), channel types without a twin in the config,
   tokens without a value, secret references that do not resolve (existence only, Q-885). `run`
   calls it before making a tenant and fails the scenario at setup with those reasons; the step
   code keeps its own guard.
8. **CLI `check`** (`src/cli.ts`). `spur-holdout check --scenarios <path> [--set <id>] --target
   <local|aws> [--target-config <file>]`, with the same path, set and config rules as `run`. Prints
   one line per scenario the target cannot run, `<set>/<name>: <reason>[; <reason>]`, then a count
   line; nothing else. No network call, no AWS call, no tenant. Exit 0 when all can run, 1
   otherwise, 2 for usage errors or an invalid scenario. `USAGE` and the README describe it.
9. **README** (`tools/holdout-runner/README.md`, "The aws target"): the twin section with an
   example that holds no secret, secret references, the tokens per type, the clean-up and what
   remains for G6-09, the `check` command and what it cannot see (Q-885).
10. **Runbook** (builder's choice of wording): G6-09 runs `spur-holdout check` before `run`, and its
    clean-up keeps only what the runner cannot do (closing the runner user, any line the report's
    clean-up section lists). This planner leaves the runbook to the builder.

## Acceptance criteria
- [ ] AC1 Integration test (stand-in, compose twins): a fixture scenario written by the test, in a
  temporary folder outside the checkout (not a holdout scenario), binds `sftp`, `ftp`, `ftps`,
  `smtp`, `imap` and `pop3` channels only through the new tokens, with `{twin.password}` in
  `secrets`; it passes on `--target aws` with a config whose passwords are one `env` and one `file`
  reference, and passes unchanged on `--target local` (CR-065 section 1, Q-886).
- [ ] AC2 A config with a literal password, an unknown secret-named key, a relative secret file
  path, or a host naming production exits 2 naming the field only; a secret file inside the
  checkout or inside the scenario root, or an unset variable, fails setup naming the field (and the
  variable name), not the value (REQ-SEC-001, REQ-CH-004).
- [ ] AC3 Holdout hygiene: with distinctive secret values and API keys, neither the printed report,
  the JSON report, stdout nor stderr of `run` and `check` contains any of them, including when a
  twin's error text quotes the password (the scrubber); the runner still refuses a scenario path
  inside its checkout (exit 2); failures stay scenario name and symptom only (section 17).
- [ ] AC4 Load rules: `{twin.password}` in `channels.<code>.settings`, a `secrets` value that mixes
  text and a token, `{twin.hostKeys}` inside a longer string, a token on a type its row excludes,
  and any token in a format 1 `secrets` exit 2 naming the path and rule (CR-065 section 1).
- [ ] AC5 A scenario with a token the target has no value for fails with `channel <code>: <token>
  has no value on target aws` and no `create-tenant` invoke happens (CR-065 section 4).
- [ ] AC6 Clean-up (stand-in): after a passing scenario, a failing one and one interrupted with
  Ctrl-C, every channel of the scenario's tenant reads back `active: false`, and a GraphQL call with
  the tenant's admin key or any role key it made is refused as unauthenticated (REQ-SEC-005).
- [ ] AC7 A clean-up call that fails twice (fake fetch) leaves the scenario's result and the exit
  code unchanged and adds `<set>/<name>: clean-up incomplete: <what remained>` to the printed and
  JSON report, with counts and kinds only (Q-883).
- [ ] AC8 `check` on a fixture root lists exactly the scenarios that `run` on the same target fails
  at setup, with the same reasons, for each reason kind of deliverable 7; it makes no network or
  AWS call (fake fetch and invoke record none) and exits 0, 1 or 2 as specified (Q-885).
- [ ] AC9 Every fixed operation the `aws` target sends is in `persisted-documents.json` and the
  unit test that compares it with `documents.ts` passes; the stand-in API resolves each new id
  (REQ-API-006, Q-867).
- [ ] AC10 The local target's existing tests pass unchanged; no CI job runs the `aws` target against
  AWS (Q-690).

## Test plan
- Unit: config parsing (each new field, refusals), secret resolution (env, file, refusals, size),
  token rules and replacement (list replacement of `hostKeys`, secrets), capability table reasons,
  scrubber, clean-up order and retry with a fake fetch, CLI `check` with fixture roots in a temp
  folder.
- Integration: extend `test/aws-target.int.test.ts` with AC1, AC5, AC6 on the compose stack, and a
  `twin-defaults` test that reads `docker/compose.yaml` (Q-886).

## Out of scope
- Status faults, `s3` and `as2` twins, operator actions and the `runs`, `channels` and `archives`
  reads on `aws` (WP-608g, WP-608h).
- Deleting tenants or disabling the runner user (G6-09 stays a human step). Deploying twins.
- Editing `specs/holdout-format.md` (the spec owner applies CR-065). Reading holdout scenarios.

## Size
About 1,200 to 1,500 changed lines with tests (about 650 of them tests), plus the regenerated
manifest.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
