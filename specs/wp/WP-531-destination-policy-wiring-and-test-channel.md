# WP-531: Destination policy wiring, `testChannel`, and the plain `ftp` warning (CR-038)
Phase: P5 · Packages: apps/api (`config.ts`, `channel-registry.ts`, `wiring.ts`), apps/worker (`src/local/channels.ts`), packages/channels (`destination/` policy factory only), apps/web (channel config screen) · Depends on: WP-412, WP-413, WP-502, WP-509
Requirements: REQ-SEC-012, REQ-CH-005, REQ-CH-013, REQ-ARC-002, REQ-WEB-009; CR-038 section 3 and its Decision (open points 2, 3 and 4); Q-573; review finding R-01 (part)

## Goal
The destination policy is on wherever the product runs as a shared service and off on a laptop. Under `SPUR_RUNTIME=aws` the API builds its channel registry with the policy on, plus the operator's allowed networks. Under `local` and `memory` the policy is off. `testChannel`, which runs in the API process, answers a refused destination the same way for every refused address. The console warns that plain `ftp` is not encrypted. With this package, WP-412 and WP-413 take effect in the API. The `aws` worker registry does not exist yet (`apps/worker/src/lambda/container.ts` registers no types); WP-604 builds it and must pass the same policy.

## Inputs
- WP-412 and WP-413: `DestinationPolicy`, the register functions that require it, and the `// WP-531` placeholders.
- `apps/api/src/config.ts` (`apiEnvSchema`, `SPUR_RUNTIME`, `SPUR_EGRESS_ADDRESSES`), `apps/api/src/channel-registry.ts` (`apiChannelRegistry`), `apps/api/src/wiring.ts` (`buildApi`), `apps/api/src/sources/channels.ts` (`test`, settings checks on save).
- `apps/worker/src/local/channels.ts` (`buildLocalChannelRegistry`, runtime `local` or `memory` only).
- `apps/web/src/components/config/channels-screen.tsx` and `apps/web/src/lib/form-schemas.ts` (forms generated from the settings schemas, REQ-WEB-009).
- CR-038 open points: 2 (one allowed-network list per environment, set by the operator), 3 (keep plain `ftp`, warn in the console), 4 (`CHANNEL_UNREACHABLE` at connect, `CONFIG_INVALID` at save).

## Deliverables
1. **Policy factory** in `packages/channels`: `destinationPolicyFor(runtime, allowedNetworks)`. It turns enforcement on for `aws` and off for `local` and `memory`. The API and the worker call it, so the rule lives in one place.
2. **API configuration**: `apiEnvSchema` gains `SPUR_CHANNEL_ALLOWED_NETWORKS`, a comma-separated list of CIDRs, validated with Zod (IPv4 and IPv6 prefixes), default empty. A bad entry stops the API at start with `CONFIG_INVALID` that names the variable, never its value.
3. **API registry**: `apiChannelRegistry` takes the policy, and `buildApi` passes `destinationPolicyFor(env.SPUR_RUNTIME, env.SPUR_CHANNEL_ALLOWED_NETWORKS)`. The placeholders of WP-412 and WP-413 in `apps/api` are removed.
4. **Worker registry**: `buildLocalChannelRegistry` passes `destinationPolicyFor(runtime, [])`. Its runtime is `local` or `memory` only, so the policy stays off; the code and a comment make plain that the `aws` registry of WP-604 passes the API's policy.
5. **`testChannel`**: a refused destination returns `ChannelTestResult` with `ok: false`, `errorCode: CHANNEL_UNREACHABLE` and the fixed refusal message, with no address or host name in the message or the details (REQ-CH-005 as amended). Settings refused on save, a literal private address or `http://` under `aws`, are `UserError`s with code `CONFIG_INVALID` on the field path (REQ-API-004). The same check applies to channels in an applied config bundle, because bundle import validates through the same registered schemas. A host name that does not resolve answers its own fixed message, not the refusal message (AC9, SPEC-Q-573).
6. **Console**: the channel form shows a short warning when the type is `ftp` that the connection, credentials included, is not encrypted, and points to `ftps` or `sftp` (CR-038 open point 3). The warning is keyed on the type, so no form code is written per field.

## Acceptance criteria
Each security case is a test written first: it fails on main and passes after the change.
- [ ] AC1 With `SPUR_RUNTIME=aws`, `testChannel` through the GraphQL API for an `http-out` channel to `http://127.0.0.1:<port>`, an `sftp` channel to `10.0.0.5`, and an `http-out` channel to `https://169.254.169.254/` (saved before the policy, or seeded directly) each answer `ok: false` with the same `errorCode` and the same `message`, and a loopback listener records no connection (REQ-CH-005 as amended, REQ-SEC-012, CR-038 section 4).
- [ ] AC2 With `SPUR_RUNTIME=aws`, `upsertChannel` with an `http-out` `url` of `http://partner.example/` or an `sftp` `host` of `192.168.1.10` returns a `UserError` with code `CONFIG_INVALID` on that field. Nothing is stored and no audit entry is written (REQ-CH-009 and REQ-CH-013 as amended, REQ-API-004).
- [ ] AC3 With `SPUR_RUNTIME=aws` and `SPUR_CHANNEL_ALLOWED_NETWORKS=10.20.0.0/16`, `testChannel` to a listener reached through an address in that network gets past the policy (CR-038 open point 2). In the test the network is mapped to loopback through the injected resolver, not a real route.
- [ ] AC4 A malformed `SPUR_CHANNEL_ALLOWED_NETWORKS` stops the API at start with `CONFIG_INVALID`, and the error does not contain the value.
- [ ] AC5 With `SPUR_RUNTIME=local` and `memory`, `testChannel` and the twin flows of `pnpm dev` work against loopback twins as before. The worker's local registry is built with the policy off (CR-038 "Compatibility").
- [ ] AC6 Applying a config bundle under `aws` with a channel whose `host` is a literal private address is refused with a `CONFIG_INVALID` problem on that channel (REQ-CH-013).
- [ ] AC7 The channel form shows the unencrypted warning for `ftp` and not for `ftps` or `sftp` (component test) (CR-038 open point 3).
- [ ] AC8 The existing `testChannel`, channel CRUD and bundle tests pass unchanged under `memory` (WP-502 minimum: CRUD with audit and validation errors).
- [ ] AC9 With `SPUR_RUNTIME=aws`, `testChannel` for a channel whose host name does not resolve (the injected resolver answers `ENOTFOUND`) answers `ok: false`, `errorCode: CHANNEL_UNREACHABLE` and a fixed message that says the name could not be resolved, which differs from the refusal message of AC1. Neither message holds the host name or an address (REQ-CH-005, REQ-CON-008; added 2026-12-25 by the spec owner's follow-up plan; see Q-573 for the trade-off).

## Test plan
- API integration tests with `SPUR_RUNTIME=aws` set in the test's environment and an injected resolver, for AC1 to AC4 and AC6. No AWS adapter is needed: the tests build the API with the memory adapter set and only the policy as under `aws`.
- A component test for AC7.
- Test names carry the ids, for example `CR-038 REQ-CH-005 testChannel answers the same for every refused address`.

## Out of scope
- The `aws` worker registry and its policy (WP-604).
- Moving `testChannel` out of the API process, the channel subnet, and blocking the metadata service (CR-038 option 3): WP-601 and WP-602.
- A per-tenant allowed-network list (CR-038 open point 2, rejected alternative).

## Size
About 600 to 900 changed lines with tests.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
