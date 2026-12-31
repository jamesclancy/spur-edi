# WP-903: Generated reference: channel settings, envelope settings, partner attributes, error codes
Phase: P9 · Packages: tools/docs-site (reference generator and staleness test), docs/guide/reference (generated pages, committed), apps/web (scripts/form-registry.ts and src/lib/form-schemas.ts, only to share the conversion) · Depends on: WP-901, WP-902
Requirements: REQ-WEB-009, REQ-CH-004, REQ-ENV-005, REQ-ENG-007; P9 backlog entry 1 ("generating the channel settings reference from the Zod settings schemas keeps it accurate")

## Goal
The guide's reference section is generated, never hand-written: one page per channel type with its
inbound and outbound settings and secret fields, one page of envelope profile settings per editype,
the partner attributes, and the error code catalogue. The generator uses the same Zod to JSON Schema
conversion as the console forms, and a test fails when a schema changes without the pages being
regenerated.

## Inputs
WP-902's descriptions; `buildFormSchemas` and `createFormRegistry` (apps/web, REQ-WEB-009);
`ERROR_CATALOGUE` in `packages/domain/src/errors.ts`; WP-901's site build and anchor index.

## Deliverables
1. One conversion for both consumers. If the builder moves `buildFormSchemas`, `toFormJsonSchema` and
   the form registry out of `apps/web` so the docs tool can import them, they go to a package both may
   depend on, without behaviour change: the console's emitted `form-schemas.json` stays byte-identical
   (test).
2. `pnpm docs:gen` writes `docs/guide/reference/`:
   - `channels/<type>.md`: direction and mode, then a table per direction of field path, type,
     required, default, allowed values and description; the secret fields, marked write-only (REQ-CH-004);
     a stable anchor per type and direction (`#<type>-in`, `#<type>-out`) and per field.
   - `envelopes.md`: one section per editype with envelope settings, the same table, and a note on
     inheritance (tenant default, editype default, partner override; REQ-ENV-005).
   - `partner-attributes.md`.
   - `errors.md`: every catalogue code with severity, retryable and help text, one anchor per code
     (REQ-ENG-007).
   Each page starts with a line saying it is generated and from which source.
3. Deterministic output: sorted types, fields in schema order, no timestamps.
4. A staleness test in `tools/docs-site`: regenerate in memory and compare with the committed pages;
   on a difference it fails and names `pnpm docs:gen`.
5. `nav.yaml` entries for the reference pages.

## Acceptance criteria
- [ ] AC1 Every type and direction the channel registry returns has a page section, and every page
  section names a registered type (test against the registry; REQ-WEB-009).
- [ ] AC2 Every envelope variant of `envelopeProfileSettingsSchema` and every code in `ERROR_CATALOGUE`
  has its section and anchor (test).
- [ ] AC3 Changing one field description in a fixture schema makes the staleness test fail with the
  file name and the regeneration command.
- [ ] AC4 The console's `form-schemas.json` is byte-identical before and after this work package.
- [ ] AC5 No generated page shows a secret value or default for a secret field (REQ-CH-004).
- [ ] AC6 `pnpm docs:build` passes its link check with the generated pages; two generator runs give
  identical files.

## Test plan
Vitest in `tools/docs-site`: coverage against the registry and catalogue, staleness, determinism; the
form-schema equality test in `apps/web`.

## Out of scope
Field descriptions themselves (WP-902); hand-written channel guides (WP-905); console help links
(WP-910); GraphQL API reference.

## Frozen contracts
None.

## Size
About 700 to 1,000 changed lines, not counting the committed generated pages.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
