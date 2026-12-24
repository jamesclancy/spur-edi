# WP-522b: Config bundles carry a partner's acknowledgement leg by code
Phase: P5 · Packages: packages/db (src/repositories/bundles.ts, src/repositories/bundle-import.ts and their tests), apps/api (bundle integration tests only) · Depends on: WP-522, WP-317
Requirements: REQ-ACK-002, REQ-API-008, REQ-API-009, REQ-DB-006, REQ-SEC-001; section 3 "Config bundle"; section 7 `route_outbound`, `partner.attributes`; Q-338 (decided 2026-12-24: fix it); CR-037 decision point 7 (approved 2026-12-24)

## Goal
A partner's acknowledgement leg survives export and import. Today the partner setting `acknowledgement.outboundLegId` (`packages/domain/src/config/partner.ts`) holds the id of a `route_outbound` row, and a bundle carries partner attributes as stored. In another tenant that id names no leg, and the acknowledgement goes to the reply leg or nowhere. Within one tenant the id breaks too: applying a bundle that replaces a route deletes its legs and inserts new ones with new ids (`applyRoute` in `bundle-import.ts`). After this package, a bundle names the leg by a portable key, `{ route: <route code>, seq: <leg seq> }`, and the import turns it back into the target tenant's leg id once the routes are written, so WP-522's round trip holds for such partners.

## Inputs
- Q-338 and CR-037 decision point 7: fix the bundle; holdout manifests get no `ackLeg` field.
- `packages/db/src/repositories/bundles.ts` (`readConfig`: partners with `redactSecrets(p.attributes)`; routes with legs by `seq`), `bundle-import.ts` (`partnerSchema` with `attributes: json`, `APPLY_ORDER` with `partners` first and `routes` last, `applyRoute`, the diff, `diffHash`, preview and apply in one transaction).
- `acknowledgementSettingsSchema` (`outboundLegId: idSchema.optional()`), `partnerAttributesSchema`.
- WP-317: how the engine reads the acknowledgement settings (unchanged here).

## Deliverables
- **Export:** a partner whose attributes hold `acknowledgement.outboundLegId` is written with `acknowledgement.outboundLeg: { "route": "<route code>", "seq": <n> }` in its place; the id never appears in a bundle. A leg id that names no leg of the tenant (already dangling) is exported without the field, and the export's manifest lists the partner code under a warning.
- **Scope:** a selected export that includes such a partner also includes the route the leg belongs to, the way owned parts travel (Q-215, Q-217), so the bundle can always be resolved.
- **Import schema:** the partner's `acknowledgement.outboundLeg` is validated (`route` a code, `seq` a positive integer). A bundle that still carries an `outboundLegId` is refused with a `UserError` naming the partner code, since an id from another tenant cannot be resolved.
- **Apply:** after every route is written (a second pass at the end of `APPLY_ORDER`), each imported partner's `outboundLeg` is resolved to the target tenant's `route_outbound` id by route code and `seq`, and stored as `outboundLegId`, so the stored attributes and the engine do not change. A route or `seq` that the target tenant does not have after the apply is a `UserError` naming the partner and route codes, and the transaction rolls back.
- **Diff and preview:** the canonical diff compares partners by the portable key, so a second preview after a round trip shows no change; `diffHash` covers it.
- **Same tenant:** a bundle that replaces a route of the tenant also re-points every partner whose leg was on that route by `seq`, including partners the bundle does not list. A leg `seq` the new route lacks clears that partner's leg (back to the reply leg) and the preview lists the partner as updated.
- No frozen contract changes: partner attributes are `jsonb` and GraphQL `JSON`; `packages/db/schema` and `apps/api/schema.graphql` are untouched.

## Acceptance criteria
- [ ] AC1 Round trip across two tenants: tenant A has a partner whose acknowledgement is delivered on leg 2 of route `R`. Export from A, then preview and apply into an empty tenant B. B's partner holds the id of B's own leg 2 of `R`, and a second preview into B shows no change (REQ-ACK-002, REQ-API-009, WP-522 AC2).
- [ ] AC2 The exported archive contains no leg id, route id or any other tenant-specific id for that partner. It contains `{ route: "R", seq: 2 }` (REQ-DB-006, section 3).
- [ ] AC3 Re-applying A's own bundle to A, which replaces route `R` and its leg ids, leaves the partner pointing at the new leg 2. A partner not in the bundle, whose leg was on `R`, is re-pointed too.
- [ ] AC4 A bundle whose partner names route `X` or `seq` 9, which the target does not have after the apply, is refused with a `UserError` naming the partner and route codes. Nothing is applied.
- [ ] AC5 A bundle that carries a raw `outboundLegId` is refused with a `UserError`, and nothing is applied.
- [ ] AC6 A selected export of the partner alone includes route `R`, and applies cleanly into an empty tenant.
- [ ] AC7 After AC1, a file from the partner in tenant B has its acknowledgement delivered on leg 2's channel. This is shown with the memory adapter set and the engine's acknowledgement step (REQ-ACK-002, WP-317).
- [ ] AC8 Preview and apply stay admin-only and audited. An apply into tenant B never reads tenant A's legs (REQ-API-008, REQ-SEC-001).

## Test plan
- Integration tests in `apps/api/test/` with Testcontainers Postgres, as WP-522's tests run (AC1 to AC6, AC8).
- One engine-level test with the memory adapters for AC7.
- Unit tests for the export and resolve helpers in `packages/db/test/`.
- Test names carry ids, for example `Q-338 acknowledgement leg survives a round trip`.

## Out of scope
- `auto` on inbound legs (Q-337, deferred).
- Any change to how the engine reads `outboundLegId`.
- Bundle CLI push and pull (WP-607).

## Size
About 600 lines with tests.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
