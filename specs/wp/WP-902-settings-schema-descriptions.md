# WP-902: Field descriptions in the channel, envelope and partner settings schemas
Phase: P9 · Packages: packages/channels (settings schemas of every channel type), packages/domain (src/config: envelope profile settings, partner attributes, shared channel settings), apps/web (form tests only) · Depends on: WP-401, WP-509, WP-703b, WP-704, WP-708, WP-714, WP-317
Requirements: REQ-WEB-009, REQ-CON-003, REQ-CH-001 to REQ-CH-013, REQ-ENV-001 to REQ-ENV-005, REQ-ACK-002, REQ-ACK-004; P9 backlog entry 1

## Goal
Every field of every channel settings schema, envelope profile variant and partner attributes schema
carries a short description in the Zod schema itself. The console forms already show them
(REQ-WEB-009), and WP-903 generates the settings reference from them, so the forms and the reference
read one source. Validation does not change.

## Inputs
The registered channel types (`packages/channels` registry, as `apps/web/scripts/form-registry.ts`
registers them); `envelopeProfileSettingsSchema` and `partnerAttributesSchema` in `packages/domain`;
spec sections 11 and 12 for what each field does; `apps/web/src/lib/form-schemas.ts` (the conversion).

## Deliverables
1. A `description` (Zod `.meta` or `.describe`) on each leaf field and each object or array field of the
   schemas above, and on each secret field the registry lists. Text in Spur's own words, from sections
   11 and 12: what the field does, its unit, its default when the schema has one. Envelope fields name
   the envelope element they fill by tag and position (for example "UNB sender identification"); they
   copy no UNECE or ASC X12 wording (Q-1095, ADR-012).
2. A test that walks the JSON Schema of every registered type and direction, every envelope variant
   and the partner attributes, and fails on a field without a description.
3. A test that proves validation is unchanged: the JSON Schema of each schema with descriptions
   removed equals the schema before this work package (snapshot committed in the test, taken first).

## Acceptance criteria
- [ ] AC1 Every field of every registered channel type and direction, every envelope profile variant
  and the partner attributes has a non-empty description (REQ-WEB-009).
- [ ] AC2 Removing descriptions gives JSON Schemas equal to the pre-change snapshots; the existing
  channel, domain and console form tests pass unchanged (REQ-CON-003).
- [ ] AC3 Descriptions state units for durations, sizes and counts, and name the spec behaviour
  where one applies (for example duplicate window, post-action, filename template tokens; REQ-CH-001
  to REQ-CH-003, REQ-ACK-004).
- [ ] AC4 The console's channel and envelope forms show the new text (one component test per form
  kind).
- [ ] AC5 No description contains text copied from a UNECE directory or an ASC X12 publication
  (reviewer check; Q-1095, ADR-012).

## Test plan
Unit tests in `packages/channels` and `packages/domain` for coverage and unchanged validation; one
component test per form kind in `apps/web` only if the existing form tests do not already show
descriptions.

## Out of scope
New fields, changed defaults or changed validation; the generated reference (WP-903); GraphQL
descriptions (the schema is frozen).

## Frozen contracts
None. `apps/api/schema.graphql` is not touched.

## Size
About 700 to 1,100 changed lines.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
