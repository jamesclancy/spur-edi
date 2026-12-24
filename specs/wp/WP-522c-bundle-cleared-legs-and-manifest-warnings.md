# WP-522c: Bundle import clears a lost acknowledgement leg, and the manifest lists dangling legs (Q-380 follow-up)
Phase: P5 · Packages: packages/graphql (src/bundles.ts: `configDiff`, the manifest schema, `buildBundleArchive`; tests), apps/api (src/sources/bundles.ts; test/bundles.int.test.ts), packages/db (src/repositories/bundle-import.ts: the `SPEC-Q-380` refusal only, and its test) · Depends on: WP-522b
Requirements: REQ-ACK-002, REQ-API-008, REQ-API-009, REQ-DB-006, REQ-SEC-001; section 3 "Config bundle"; WP-522b deliverables "Export" and "Same tenant"; Q-380 (readings accepted 2026-12-24, with this follow-up), Q-338, Q-215 point 2, Q-217 point 6

## Goal
WP-522b had to stay inside `packages/db`, so two of its deliverables were cut short (Q-380 points 1 and 2). An import that replaces a route and loses the `seq` of a partner's acknowledgement leg is refused today, and the partner codes whose leg already dangled at export are computed but never written into the bundle. After this package, such an import clears that partner's leg (back to the reply leg). The partner shows as an ordinary updated entity in the preview and is audited like any other change, as WP-522b's "Same tenant" deliverable says. The export writes `danglingAckLegs` into the bundle manifest.

## Inputs
- Q-380 and its "Options" text: `configDiff` adds an update of every partner outside the bundle whose leg `seq` the bundle's version of its route lacks (attributes without the leg), so the apply writes it as an ordinary listed and audited update; `buildBundleArchive` takes the dangling legs into the manifest.
- WP-522b as merged: `readConfig` returns `danglingAckLegs` (sorted partner codes) and exports partners with `acknowledgement.outboundLeg: { route, seq }`; the apply's re-point pass and its `SPEC-Q-380` refusal in `bundle-import.ts`.
- `packages/graphql/src/bundles.ts`: `manifestSchema`, `BundleManifest`, `buildBundleArchive`, `readBundleArchive`, `configDiff`, `importImage`, and `diffHashOf` (over the change list).
- `apps/api/src/sources/bundles.ts`: `exportConfig` (`readConfig`, then `buildBundleArchive`), `diffIn` (`configDiff` of the bundle against the whole tenant), the apply (writes the bundle entities, then audits each change it finds in the diff).

## Deliverables
1. **Diff (Q-380 point 1).** `configDiff` adds, for each partner of the target that the bundle does not list, an `update` when the partner's `acknowledgement.outboundLeg` names a route the bundle carries and the bundle's version of that route has no outbound leg with that `seq`. `before` is the partner's current image; `after` is the same image without `acknowledgement.outboundLeg`. A partner the bundle lists is compared as today. Its leg `seq` missing from the bundle's route stays refused with WP-522b AC4. `diffHashOf` covers the new changes.
2. **Apply.** The apply writes each such update as it writes any partner update, so the stored attributes lose `outboundLegId` and the partner falls back to the reply leg (REQ-ACK-002). It audits the update from the diff. The `SPEC-Q-380` refusal in `bundle-import.ts` is replaced by this path; the re-point of partners whose `seq` is still on the new route (WP-522b AC3) stays.
3. **Stale previews.** A preview taken before the target's partner or route changed no longer matches its hash, and apply refuses it as stale, as it does today.
4. **Manifest (Q-380 point 2).** The manifest gains an optional `warnings: { danglingAckLegs: string[] }`, sorted partner codes, written only when the list is not empty. `exportConfig` passes `readConfig`'s `danglingAckLegs` to `buildBundleArchive`. `readBundleArchive` accepts a manifest with or without `warnings`, and `formatVersion` stays 1. The export audit carries the manifest, so it carries the warning too.
5. **No frozen change.** `ConfigBundle.manifest` is GraphQL `JSON`, partner attributes are `jsonb`; `apps/api/schema.graphql` and `packages/db/schema` do not change.

## Acceptance criteria
- [ ] AC1 Tenant A: partner `P` (not in the bundle) has its acknowledgement on route `R` leg 3. Preview a bundle whose route `R` has legs 1 and 2 only: the change list has an `update` of partner `P` whose `after` has no acknowledgement leg, and the import is not refused (WP-522b "Same tenant", Q-380 point 1).
- [ ] AC2 Applying that preview clears `P`'s `outboundLegId`, writes one audit event for `P`'s update, and a second preview shows no change (REQ-API-008, REQ-API-009).
- [ ] AC3 After AC2, a file from `P` has its acknowledgement delivered on the reply leg, shown with the memory adapter set and the engine's acknowledgement step (REQ-ACK-002).
- [ ] AC4 A partner whose `seq` is still on the new route is re-pointed and gets no update in the diff (WP-522b AC3 unchanged).
- [ ] AC5 A partner the bundle lists, naming a `seq` its route in the bundle lacks, is still refused with a `UserError`, and nothing is applied (WP-522b AC4 unchanged).
- [ ] AC6 Exporting a tenant where partner `Q`'s leg id names no leg writes `"warnings": { "danglingAckLegs": ["Q"] }` into `manifest.json` and into the `config_bundle` row's manifest; an export with no dangling leg has no `warnings` key, and two exports of the same configuration still differ only in bundle id and export time (Q-380 point 2, section 3).
- [ ] AC7 A bundle exported before this package, with no `warnings`, previews and applies as before; a bundle with `warnings` reads back with the list (WP-522 round trip).
- [ ] AC8 Preview and apply stay admin-only and audited; an apply into tenant B never reads tenant A's data (REQ-API-008, REQ-SEC-001).

## Test plan
- Unit tests in `packages/graphql/test` for `configDiff` (AC1, AC4, AC5) and the manifest (AC6, AC7).
- Integration tests in `apps/api/test/bundles.int.test.ts` with Testcontainers Postgres (AC1, AC2, AC5 to AC8).
- One engine-level test with the memory adapters for AC3, as WP-522b AC7.
- Test names carry the ids, for example `Q-380 a lost acknowledgement leg is cleared and listed as an update`.

## Out of scope
- Showing the manifest warning on the Config bundles screen (WP-512).
- Any other bundle warning, and bundle CLI push and pull (WP-607).
- Changing what a selected export pulls in (Q-380 point 3, accepted as built).

## Size
About 400 to 600 changed lines with tests.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
