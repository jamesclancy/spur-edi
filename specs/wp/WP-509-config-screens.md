# WP-509: Config screens
Phase: P5 · Packages: apps/web (config routes), packages/ui · Depends on: WP-506, WP-004, WP-401
Requirements: REQ-WEB-004, REQ-WEB-005, REQ-WEB-007, REQ-WEB-009, REQ-CH-004, REQ-ARC-004, REQ-PRT-011, REQ-CL-001, REQ-CNT-002, REQ-API-004, REQ-API-005; section 14 screens Partners, Channels, Routes, Translations, Code lists, Counters and state; section 15 role matrix

## Goal
Developers configure flows in the console. They manage partners with identifiers, groups, envelope profiles and acknowledgement SLA. They manage channels through forms generated from each channel type's Zod settings schema, so a new channel type needs no new form code. They can set secrets (admin only, write-only), test connections and see egress IPs. They build routes with inbound and outbound legs, merge policy and schedule, and dry-run a route with a sample file. They edit translation rules with a which-rule-fires tester, and code lists with grid editing and CSV import and export. They view counters, and admins can reset one with a typed confirmation. Everything runs against the mock API.

## Inputs
- Section 14 (REQ-WEB-009, screens table), section 13 (config queries and mutations, `UserError`, `createUpload`), section 12 (rule scoring, envelope profile settings), section 11 (REQ-CH-004), section 15.
- WP-506: shell, typed documents, `DataTable`, `RoleGate`, Playwright and axe setup.
- WP-004: envelope profile settings Zod schemas in `packages/domain`. WP-401: per-type channel settings and secret schemas in `packages/channels`.
- Zod 4 JSON Schema conversion (ADR-011), react-hook-form (ADR-009).
- Open: Q-026 (search hint).
- Decided: Q-073 (uploads), Q-074 (no new delete mutations; 'delete' means deactivate), Q-075 (typed confirmation: the user types the counter key).

## Deliverables
Routes under `apps/web/app/t/[tenant]/config/`:
- `packages/ui` `SchemaForm`: renders a react-hook-form form from a JSON Schema converted at build time from a Zod schema (REQ-WEB-009). It covers strings, numbers, booleans, enums, nested objects, arrays and optional fields, and shows `description` text as help. Fields marked secret in the WP-401 secret schema render as write-only inputs that never show a stored value (REQ-CH-004). Server `UserError.field` paths map to inline field errors (REQ-API-004).
- Partners `/config/partners`: list with search, active and group filters. Create and edit with identifiers (standard, qualifier, value), group membership, `ackSlaMinutes` and attributes. Partner groups. Envelope profiles per partner and editype through `SchemaForm` on the envelope settings schema. Delete per Q-074.
- Channels `/config/channels`: list by direction and type. Create and edit with `SchemaForm` for the chosen type's settings. "Set secret" (admin only) through `setChannelSecret`. "Test connection" through `testChannel`, showing latency or the typed error. Egress IPs from `egressAddresses` (REQ-ARC-004).
- Routes `/config/routes`: route form with mode, active and settings. Ordered inbound legs (channel, editype or auto, message type, fixed partners, unknown-partner policy). Ordered outbound legs (channel, editype, message type, partner or group, test indicator, envelope profile, merge policy `none`, `per-run` or `window`). Channel schedule shown from the inbound channel's cron and timezone. "Dry run": upload a sample through `createUpload(SAMPLE)` and a presigned PUT, call `dryRunRoute`, and show outputs, previews and issues.
- Translations `/config/translations`: list and edit rules (editype, message type, alt, partner or group filters, mapping, pinned version, priority, active). The which-rule-fires tester calls `resolveTranslation` and shows the winning rule, score and all candidates (REQ-PRT-011). An `AMBIGUOUS_TRANSLATION` `UserError` on save is shown on the form.
- Code lists `/config/code-lists`: list. A grid editor over `entries` with server pagination, add, edit and remove rows, and save through `upsertCodeList`. CSV import through `createUpload(CODE_LIST_CSV)` and `importCodeListCsv` with `MERGE` or `REPLACE`. CSV export built in the browser from all pages of `entries` (REQ-CL-001).
- Counters and state `/config/counters`: list by prefix with values. Reset (admin only) asks for the typed confirmation per Q-075 before calling `resetCounter` (REQ-CNT-002).
- All tables use `DataTable` with URL params (REQ-WEB-005). Edit actions are hidden or disabled below developer, secret and reset actions below admin (REQ-WEB-004).

## Acceptance criteria
- [ ] AC1 `SchemaForm` renders a correct form for every channel type registered in `packages/channels` and for each envelope profile schema, with no per-type form code. A test registers a new dummy channel type schema and gets a working form with no other change (REQ-WEB-009).
- [ ] AC2 A secret field never shows a stored value, and submitting it calls `setChannelSecret`, not `upsertChannel`. A developer does not see "Set secret". An admin does (REQ-CH-004, section 15).
- [ ] AC3 A `UserError` with `field: ["settings", "host"]` shows inline on the host field (REQ-API-004).
- [ ] AC4 Partners, channels, routes, rules and code lists can each be created and edited end to end against the mock API, and the list shows the result ("CRUD").
- [ ] AC5 "Test connection" shows latency on success and `errorCode` and message on failure.
- [ ] AC6 Route dry run uploads the sample to the presigned URL, calls `dryRunRoute` with the returned key, and shows outputs and issues (section 14 "dry run with a sample file", REQ-API-005).
- [ ] AC7 The which-rule-fires tester shows the winning rule, its score and every candidate with its score (REQ-PRT-011).
- [ ] AC8 Code list CSV import in both modes calls `importCodeListCsv` with the uploaded key. CSV export downloads a file whose header is the list's columns and whose rows equal all entries (REQ-CL-001).
- [ ] AC9 Counter reset is shown only to admins, needs the typed confirmation, and calls `resetCounter` (REQ-CNT-002).
- [ ] AC10 Operators and viewers see the config screens read-only, with no create, edit, delete, secret or reset controls (REQ-WEB-004).
- [ ] AC11 Every config screen and form passes axe with no serious or critical violations in light and dark themes, and every form is usable by keyboard with labelled fields and announced errors (REQ-WEB-007).

## Test plan
- Unit tests for `SchemaForm` against every registered schema and a dummy one (AC1 to AC3).
- Component tests with mocked GraphQL for rules, code lists and counters (AC7 to AC10).
- Playwright e2e against `pnpm api:mock` for AC4 to AC6, AC11.
- Test names carry ids, for example `REQ-WEB-009 form generated for a new channel type`.

## Out of scope
- Grammar editor (WP-510) and mapping studio (WP-511).
- Admin screens (WP-512).
- API or schema changes. Delete controls appear only where the schema has a mutation (Q-074).

## Size
If the diff will clearly exceed about 1,500 changed lines, deliver `SchemaForm`, Partners and Channels first (AC1 to AC5, AC10, AC11 for those screens), then stop and report, so the planner can split Routes, Translations, Code lists and Counters into a follow-up.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
