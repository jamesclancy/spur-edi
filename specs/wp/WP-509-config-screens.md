# WP-509: Config screens
Phase: P5 · Packages: apps/web (config routes), packages/ui · Depends on: WP-506, WP-004, WP-401
Requirements: REQ-WEB-004, REQ-WEB-005, REQ-WEB-007, REQ-WEB-009, REQ-CH-004, REQ-ARC-004, REQ-API-004 (REQ-PRT-011, REQ-CL-001, REQ-CNT-002 and REQ-API-005 moved to WP-515); section 14 screens Partners, Channels (Routes, Translations, Code lists, Counters and state moved to WP-515); section 15 role matrix

## Goal
Developers configure flows in the console. They manage partners with identifiers, groups, envelope profiles and acknowledgement SLA. They manage channels through forms generated from each channel type's Zod settings schema, so a new channel type needs no new form code. They can set secrets (admin only, write-only), test connections and see egress IPs. Everything runs against the mock API.

Split on 2026-12-21 after PR #44, per this package's Size rule: the Routes (dry run), Translations (which-rule-fires tester), Code lists (grid, CSV import and export) and Counters and state (typed-confirmation reset) screens moved to WP-515, with their deliverables, AC6 to AC9 and the parts of AC4, AC10 and AC11 for those screens. Criterion numbers are kept; the moved ones are marked, and shared criteria name the screens that stay.

## Inputs
- Section 14 (REQ-WEB-009, screens table), section 13 (config queries and mutations, `UserError`), section 12 (envelope profile settings), section 11 (REQ-CH-004), section 15.
- WP-506: shell, typed documents, `DataTable`, `RoleGate`, Playwright and axe setup.
- WP-004: envelope profile settings Zod schemas in `packages/domain`. WP-401: per-type channel settings and secret schemas in `packages/channels`.
- Zod 4 JSON Schema conversion (ADR-011), react-hook-form (ADR-009).
- Open: Q-026 (search hint).
- Decided: Q-074 (no new delete mutations; 'delete' means deactivate). Q-073 (uploads) and Q-075 (typed confirmation) now apply to WP-515.

## Deliverables
Routes under `apps/web/app/t/[tenant]/config/`:
- `packages/ui` `SchemaForm`: renders a react-hook-form form from a JSON Schema converted at build time from a Zod schema (REQ-WEB-009). It covers strings, numbers, booleans, enums, nested objects, arrays and optional fields, and shows `description` text as help. Fields marked secret in the WP-401 secret schema render as write-only inputs that never show a stored value (REQ-CH-004). Server `UserError.field` paths map to inline field errors (REQ-API-004).
- Partners `/config/partners`: list with search, active and group filters. Create and edit with identifiers (standard, qualifier, value), group membership, `ackSlaMinutes` and attributes. Partner groups. Envelope profiles per partner and editype through `SchemaForm` on the envelope settings schema. Delete per Q-074.
- Channels `/config/channels`: list by direction and type. Create and edit with `SchemaForm` for the chosen type's settings. "Set secret" (admin only) through `setChannelSecret`. "Test connection" through `testChannel`, showing latency or the typed error. Egress IPs from `egressAddresses` (REQ-ARC-004).
- **Moved to WP-515:** Routes `/config/routes` (with dry run), Translations `/config/translations` (with the which-rule-fires tester), Code lists `/config/code-lists` (grid, CSV import and export) and Counters and state `/config/counters` (typed-confirmation reset). `SchemaForm`, the `DataTable` select filters and toolbar slot, and the config dialog and client built here are reused by WP-515.
- All tables on these screens use `DataTable` with URL params (REQ-WEB-005). Edit actions are hidden or disabled below developer, secret actions below admin (REQ-WEB-004).

## Acceptance criteria
- [ ] AC1 `SchemaForm` renders a correct form for every channel type registered in `packages/channels` and for each envelope profile schema, with no per-type form code. A test registers a new dummy channel type schema and gets a working form with no other change (REQ-WEB-009).
- [ ] AC2 A secret field never shows a stored value, and submitting it calls `setChannelSecret`, not `upsertChannel`. A developer does not see "Set secret". An admin does (REQ-CH-004, section 15).
- [ ] AC3 A `UserError` with `field: ["settings", "host"]` shows inline on the host field (REQ-API-004).
- [ ] AC4 (partners, channels; routes, rules and code lists moved to WP-515) Partners, channels, routes, rules and code lists can each be created and edited end to end against the mock API, and the list shows the result ("CRUD").
- [ ] AC5 "Test connection" shows latency on success and `errorCode` and message on failure.
- AC6 Moved to WP-515.
- AC7 Moved to WP-515.
- AC8 Moved to WP-515.
- AC9 Moved to WP-515.
- [ ] AC10 (Partners, Channels; Routes, Translations, Code lists and Counters moved to WP-515) Operators and viewers see the config screens read-only, with no create, edit, delete, secret or reset controls (REQ-WEB-004).
- [ ] AC11 (Partners, Channels; Routes, Translations, Code lists and Counters moved to WP-515) Every config screen and form passes axe with no serious or critical violations in light and dark themes, and every form is usable by keyboard with labelled fields and announced errors (REQ-WEB-007).

## Test plan
- Unit tests for `SchemaForm` against every registered schema and a dummy one (AC1 to AC3).
- Component tests with mocked GraphQL for partners and channels (AC2, AC5, AC10).
- Playwright e2e against `pnpm api:mock` for AC4, AC5, AC11.
- Test names carry ids, for example `REQ-WEB-009 form generated for a new channel type`.

## Out of scope
- The Routes, Translations, Code lists and Counters and state screens (WP-515).
- Grammar editor (WP-510) and mapping studio (WP-511).
- Admin screens (WP-512).
- API or schema changes. Delete controls appear only where the schema has a mutation (Q-074).

## Size
This package delivers `SchemaForm`, Partners and Channels. It was split after PR #44: Routes, Translations, Code lists and Counters and state are WP-515.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
