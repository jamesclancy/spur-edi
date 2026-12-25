# WP-314g: Holdout format 2: channel bindings, remote preparation and tenant settings
Phase: P4 · Packages: tools/holdout-runner · Depends on: WP-314f, WP-314c, WP-314d, WP-314e, WP-522b
Requirements: CR-037 section 5 and decision points 6 and 7 (as approved); REQ-DB-006, REQ-ACK-002, REQ-ACK-004; Q-338; section 17 "Holdout scenarios"; Q-287 point 2

> CR-037 was approved on 2026-12-24, with decision points 6 (tenant settings local only, AWS at G6) and 7 (acknowledgement legs fixed in bundles by WP-522b, no manifest field) on their suggested options.

## Goal
Each scenario can give its channels their own remote folders, hosts and paths, prepare remote folders and files before it starts, and set tenant settings such as the default acknowledgement deadline, so scenarios that apply the same bundle no longer share remote folders and need not wait for each other.

## Inputs
- CR-037 section 5 (`tenant.settings`, `channels.<code>.settings`, `channels.<code>.prepare`, tokens `{scenario}`, `{twin.host}`, `{twin.port}`, `{twin.url}`).
- `createScenarioTenant` in `src/local/target.ts` (the tenant row, written today with `settings: {}`); `tenantSettingsSchema` (`packages/domain/src/config/tenant.ts`, `defaultAckSlaMinutes`).
- The `upsertChannel` mutation (section 13) and the registry's settings check, which the API applies; the WP-314b to WP-314e drivers (`prepare`, `clean`, claim keys).

## Deliverables
- `tenant.settings` validated with `tenantSettingsSchema` at load (exit 2 on an unknown key) and written into the tenant row when the local target creates the tenant, before the bundle (decision point 6, approved). On `--target aws`, a scenario with `tenant.settings` fails setup with `tenant settings: not available on target aws` until a G6 change provides a way.
- `channels.<code>.settings`: tokens replaced (`{scenario}` is a per-run, per-scenario token; `{twin.*}` from the driver of the channel's type), then the merged settings saved with `upsertChannel` after the bundle is applied and before secrets and the worker; a `UserError` fails the setup naming the channel and field paths. Secret-named keys are rejected at load (REQ-DB-006).
- `channels.<code>.prepare`: folders created and files placed through the channel's driver before the first step; removed when the scenario ends, also on failure.
- Claim keys come from the bound settings, so bound locations that contain `{scenario}` never collide.
- Acknowledgement legs: nothing in the manifest (decision point 7). They travel in the bundle by code (WP-522b, Q-338), so a scenario's bundle sets them.

## Acceptance criteria
- [ ] AC1 Two synthetic scenarios that apply the same bundle with `inboundPath` and `outboundPath` bound to `/upload/{scenario}/...` on the SFTP twin run in parallel without waiting for each other, and both pass (CR-037 section 5, integration tag).
- [ ] AC2 `prepare.folders` and `prepare.files` exist on the twin before the first step and are gone after the scenario, for `sftp`, `ftp`, `s3` and `localdir`.
- [ ] AC3 `tenant.settings.defaultAckSlaMinutes` reaches the tenant: a partner without its own SLA gets an acknowledgement deadline from it (REQ-ACK-004), shown by an `expect.acks` entry and the artifact's `ackDueAt`.
- [ ] AC4 A binding that the channel type's schema rejects fails the setup with the channel code and field path only; a secret-named key is rejected at load with exit 2.
- [ ] AC5 An unknown token, or a `{twin.url}` on a type without an HTTP twin, is rejected at load with exit 2.
- [ ] AC6 A synthetic scenario whose bundle gives a partner an acknowledgement leg other than the reply leg has the acknowledgement delivered on that leg in the scenario's fresh tenant (REQ-ACK-002, WP-522b).
- [ ] AC7 (Q-421) One bundle whose channels are bound to different folders runs as two scenarios at once on the local target without either seeing the other's files: the same-bundle version of WP-314k AC1, which WP-314k proved with two exports of the demo route while bindings did not exist.

## Test plan
- Unit tests for token replacement, schema checks and claim keys with a fake API.
- Integration tests (integration tag) on the compose twins.

## Out of scope
- Fault proxies behind `{twin.host}` and `{twin.port}` (WP-314n); here they name the twin itself.
- Fixing acknowledgement legs in bundles (WP-522b).

## Size
About 800 lines with tests.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
