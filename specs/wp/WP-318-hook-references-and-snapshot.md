# WP-318: Hook references in channel, route and envelope settings, and hook bundles in the snapshot
Phase: P3 · Packages: packages/domain (src/config: a new hooks.ts, route.ts, envelope.ts, index.ts; tests), packages/channels (src/common-settings.ts and the outbound settings of s3, localdir, sftp, ftp, http-out, smtp, as2; tests), packages/config-compiler (src/assemble.ts, src/loader.ts if the rows it reads must grow; tests), apps/web (tests only) · Depends on: WP-208, WP-306d, WP-401, WP-402, WP-403, WP-404, WP-405, WP-406, WP-407, WP-012, WP-509
Requirements: REQ-SCR-010, REQ-SCR-012, REQ-CH-001, REQ-ENV-001, REQ-ENV-002, REQ-ENV-003, REQ-ENV-005, REQ-DB-004, REQ-DB-006, REQ-ARC-006, REQ-WEB-009; CR-030 decisions 2 and 4; Q-385, Q-386, Q-387 (conservative readings); Q-335 point 4, Q-345

## Goal
A tenant can attach a hook in configuration, and the snapshot carries the hook's compiled script. After this package an outbound channel can name a filename hook, a route can name a filter hook per outbound leg, and an envelope profile can name an override hook and list the addresses it may override. Each setting is validated with Zod at the boundary. The config compiler puts every referenced hook's latest published version into the snapshot, and refuses a reference it cannot resolve. Nothing calls the hooks yet; WP-319, WP-320 and WP-321 do.

## Inputs
- CR-030 decision 4 (filename hooks in channel settings, filter hooks in leg settings, override hooks in envelope profiles), decision 2 (the profile lists the overridable addresses).
- Q-385 (a hook is a mapping, referenced as `{ "mapping": "<code>" }`, latest published version), Q-386 (filter hooks in `route.settings.outboundLegFilters` keyed by leg `seq`), Q-387 (address syntax, the listable addresses and the engine-owned ones).
- `packages/domain/src/config/route.ts` (`routeSettingsSchema`, an empty strict object), `envelope.ts` (`x12Fields`, `edifactFields`, `envelopeProfileSettingsSchema`, `resolveEnvelopeSettings`: a higher layer replaces a field as a whole), `secrets.ts` (`withoutSecretKeys`).
- `packages/channels/src/common-settings.ts` (`commonInboundShape`, the strict merge helper) and each outbound type's settings schema; `registry.ts` (`registerOutbound`, the domain registry).
- `packages/config-compiler/src/assemble.ts` (`resolveRuleVersions`, `referenced`, `mappingBundles`), the snapshot schema in `src/schema.ts` (unchanged).
- The console forms generated from the settings schemas (`apps/web/scripts/emit-form-schemas.ts`, `apps/web/src/lib/config-forms.ts`, `routing-forms.ts` edits `route.settings` as JSON) and Q-345 (an optional record left empty is left out).

## Deliverables
1. **Hook reference (SPEC-Q-385).** `packages/domain/src/config/hooks.ts` exports `hookReferenceSchema`, a strict object `{ mapping: <mapping code> }`, with the code rule mappings already use, and its type.
2. **Channel setting.** `packages/channels` gains `commonOutboundShape` with an optional `filenameHook: hookReference`, merged into every outbound type's strict settings schema the way `commonInboundShape` is, plus `parseCommonOutboundSettings`. An inbound channel with `filenameHook` is refused with `CONFIG_INVALID`.
3. **Leg setting (SPEC-Q-386).** `routeSettingsSchema` gains an optional `outboundLegFilters`: an array of strict `{ seq: positive integer, hook: hookReference }` with each `seq` at most once. The schema stays strict otherwise.
4. **Profile settings (SPEC-Q-387).** The X12 and EDIFACT envelope settings each gain two optional fields:
   - `overrideHook: hookReference`;
   - `overridableFields: string[]`, unique entries, each an address in the editype's listable set of Q-387.
   `packages/domain` exports, per editype, the listable addresses, each mapped to the settings field it replaces, and the engine-owned addresses (control numbers, counts, dates and times). An engine-owned address in `overridableFields` is refused with a message saying it is engine-owned (CR-030 decision 2); any other address outside the listable set is refused as unknown. Both fields follow the existing layer rule: a higher layer replaces each field as a whole (REQ-ENV-005, Q-335 point 4).
5. **Snapshot (SPEC-Q-385).** The config compiler collects every hook reference in active outbound channels, active routes and envelope profiles. It adds the latest published version of each referenced mapping to `mappingBundles`, next to the rule-referenced ones and without duplicates. A code that names no mapping of the tenant, or a mapping with no published version, is `CONFIG_INVALID` naming the entity, the setting and the code. A `seq` in `outboundLegFilters` that is not an outbound leg of the route is `CONFIG_INVALID` naming the route and `seq`. Because saves publish a snapshot, the save that causes either is refused.
6. **Console.** No form code: the channel and envelope forms come from the schemas (REQ-WEB-009), and the Routes screen edits `route.settings` as JSON. Tests show the fields appear and that an untouched form adds no `filenameHook`, `overrideHook` or `overridableFields` key (Q-345). If an empty optional array is saved as `[]`, the builder raises a question rather than changing `packages/ui`.

## Acceptance criteria
- [ ] AC1 `hookReferenceSchema` accepts `{ mapping: "ORD_NAME" }` and refuses a missing or empty code, an extra key and a secret-named key (REQ-DB-004, REQ-DB-006, Q-385).
- [ ] AC2 Every outbound channel type accepts `filenameHook` and still accepts its existing settings; an inbound type refuses it with `CONFIG_INVALID`; a malformed reference is refused (CR-030 decision 4, REQ-CH-001).
- [ ] AC3 `route.settings` accepts `{ outboundLegFilters: [{ seq: 2, hook: { mapping: "ONLY_EU" } }] }` and refuses a repeated `seq`, a `seq` of 0, a missing hook and any other key (CR-030 decision 4, Q-386).
- [ ] AC4 An X12 profile layer with `overridableFields: ["ISA06", "GS02"]` and an `overrideHook` parses; `ISA13`, `GS04`, `IEA01` and `SE01` are each refused as engine-owned; `ISA15`, `GS01` and `XYZ01` are refused as not listable. The same for EDIFACT with `UNB.S002.0004` (accepted), `UNB.0020` and `UNB.S004.0017` (engine-owned) and `UNB.S005.0022` (not listable) (CR-030 decision 2, Q-387).
- [ ] AC5 `resolveEnvelopeSettings` with `overridableFields` in the editype default and a different list in the partner override returns the partner's list whole; a partner layer without the field inherits it (REQ-ENV-005).
- [ ] AC6 Complete settings with the new fields still pass `completeEnvelopeSettingsSchema`, and the existing envelope, edi-core writer and engine tests pass unchanged (REQ-ENV-001, REQ-ENV-002).
- [ ] AC7 Snapshot: a tenant whose outbound channel, route and profile name hook mappings `H1`, `H2`, `H3` gets a snapshot whose `mappingBundles` hold the latest published version of each. A mapping that is both a hook and pinned by a rule at an older version appears once per version (REQ-ARC-006, REQ-SCR-010, Q-385).
- [ ] AC8 Snapshot: a reference to an unknown code, to a mapping with only a draft, and an `outboundLegFilters` `seq` the route lacks are each `CONFIG_INVALID` naming entity and code or `seq`; an inactive channel or route is not checked (REQ-ARC-006).
- [ ] AC9 Snapshot compilation stays deterministic: the same configuration gives the same checksum (WP-012).
- [ ] AC10 Console: the generated outbound channel form shows `filenameHook`, the X12 and EDIFACT envelope forms show `overrideHook` and `overridableFields`, and saving an existing profile or channel without touching them sends none of the new keys (REQ-WEB-009, Q-345).

## Test plan
- `packages/domain/test` for AC1, AC3 to AC6.
- `packages/channels/test` for AC2.
- `packages/config-compiler/test` (Testcontainers Postgres, as its existing tests) for AC7 to AC9.
- `apps/web` form tests for AC10.
- Test names carry the ids, for example `CR-030 Q-387 ISA13 is engine-owned and cannot be listed`.

## Out of scope
- Calling hooks (WP-319 to WP-321).
- Any change to `packages/db/schema` or `apps/api/schema.graphql`; settings stay `jsonb` and `JSON` (Q-385 and Q-386 option 1).
- A hook-aware console beyond the generated forms; listing hooks apart from mappings (Q-385 option 2).
- Config bundles: references are codes, so they travel with the channel, route or profile. Importing a channel, route or profile into a tenant that lacks the hook mapping fails that tenant's snapshot compile (AC8): the import's publish fails and its run ends `error` (Q-217 point 6). Pulling hook mappings into a selected export is not planned.

## Size
About 800 to 1,100 changed lines with tests.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
