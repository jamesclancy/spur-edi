# WP-515: Config screens for routes, translations, code lists and counters
Phase: P5 · Packages: apps/web (routes, translations, code-lists and counters config routes), packages/ui · Depends on: WP-509
Requirements: REQ-WEB-004, REQ-WEB-005, REQ-WEB-007, REQ-PRT-011, REQ-CL-001, REQ-CNT-002, REQ-API-004, REQ-API-005; section 14 screens Routes, Translations, Code lists, Counters and state; section 15 role matrix


> **Split 2026-12-22:** Routes and Translations are delivered here (PRs #99 and #100). Code lists (AC4 for code lists, AC8), Counters and state (AC9), the partner and channel item pages (rest of AC12), and AC10 and AC11 for those screens moved to WP-523.

## Goal
The rest of the config console. Developers build routes with inbound and outbound legs, merge policy and schedule, and dry-run a route with a sample file. They edit translation rules with a which-rule-fires tester, and code lists with grid editing and CSV import and export. They view counters, and admins can reset one with a typed confirmation. All four screens reuse the pieces WP-509 built: `SchemaForm`, `DataTable` with URL params, the config dialog and the role handling. Everything runs against the mock API. This package was split out of WP-509 after PR #44 (WP-509 AC6 to AC9, and the parts of AC4, AC10 and AC11 for these four screens); the criterion numbers below are the WP-509 ones. It also delivers the per-item pages that WP-520 and section 14 assign to the config screens, for Partners and Channels (WP-509 delivered only their list pages) as well as for the screens built here; AC12 covers them.

## Inputs
- Section 14 (REQ-WEB-009, screens table rows Routes, Translations, Code lists, Counters and state), section 13 (`routes`, `upsertRoute`, `dryRunRoute`, `translationRules`, `upsertTranslationRule`, `resolveTranslation`, `codeLists`, `codeList(id) { entries }`, `upsertCodeList`, `importCodeListCsv`, `counters`, `resetCounter`, `createUpload`, `UserError`), section 12 (rule scoring, code lists, counters), section 15.
- WP-506: shell, typed documents, `DataTable`, `RoleGate`, Playwright and axe setup.
- WP-509 (PR #44): `packages/ui` `SchemaForm` (JSON Schema forms with inline `UserError.field` errors, `readOnly` mode, announced errors), `DataTable` select filters and `toolbar` slot, `apps/web/scripts/emit-form-schemas.ts` (build-time Zod to JSON Schema), and in `apps/web/src/components/config/` the config dialog and `useConfigClient`; `apps/web/src/lib/config-documents.ts` and `config-forms.ts` (`formErrors`). The config routes live under `apps/web/src/app/t/[tenant]/config/`.
- The mock API (`pnpm api:mock`) already serves every query and mutation these screens call. Its `createUpload` returns a URL on `payloads.mock.invalid` that nothing serves, so tests intercept the PUT. Its `dryRunRoute` returns no issues, and its `importCodeListCsv` does not read the file.
- Zod 4 JSON Schema conversion (ADR-011), react-hook-form (ADR-009).
- Decided: Q-073 (uploads), Q-074 (no new delete mutations; 'delete' means deactivate), Q-075 (typed confirmation: the user types the counter key).
- Q-026 (search hint). Decided: Q-147 (Operators and Viewers see config screens read-only, shown in navigation, as AC10 says); Q-140 (per-item paths `/config/routes/[id]`, `/config/translations/[id]`, `/config/code-lists/[id]`, which WP-520 adds through a shared helper; this package needs no `?id=` deep links); Q-143 (CR-020, delivered by WP-519).

## Deliverables
Routes under `apps/web/src/app/t/[tenant]/config/`, next to the WP-509 partners and channels routes:
- Routes `/config/routes`: route form with mode, active and settings. Ordered inbound legs (channel, editype or auto, message type, fixed partners, unknown-partner policy). Ordered outbound legs (channel, editype, message type, partner or group, test indicator, envelope profile, merge policy `none`, `per-run` or `window`). Channel schedule shown from the inbound channel's cron and timezone. "Dry run": upload a sample through `createUpload(SAMPLE)` and a presigned PUT, call `dryRunRoute`, and show outputs, previews and issues.
- Translations `/config/translations`: list and edit rules (editype, message type, alt, partner or group filters, mapping, pinned version, priority, active). The which-rule-fires tester calls `resolveTranslation` and shows the winning rule, score and all candidates (REQ-PRT-011). An `AMBIGUOUS_TRANSLATION` `UserError` on save is shown on the form.
- Code lists `/config/code-lists`: list. A grid editor over `entries` with server pagination, add, edit and remove rows, and save through `upsertCodeList`. CSV import through `createUpload(CODE_LIST_CSV)` and `importCodeListCsv` with `MERGE` or `REPLACE`. CSV export built in the browser from all pages of `entries` (REQ-CL-001).
- Counters and state `/config/counters`: list by prefix with values. Reset (admin only) asks for the typed confirmation per Q-075 before calling `resetCounter` (REQ-CNT-002).
- Per-item pages, opened by the shared path helper from WP-520: `/config/partners/[id]`, `/config/channels/[id]`, `/config/routes/[id]`, `/config/translations/[id]` and `/config/code-lists/[id]`. Each loads the item by id and shows it in the same form as its list screen's dialog, editable from Developer and read-only below, replacing the shell placeholder the catch-all route shows today. An unknown id shows a not-found state, not an error. Trace links and command palette results that already point at these paths land on the item (added 2026-12-22 after PR #44's review found no package delivered the Partner and Channel item pages).
- All tables on these screens use `DataTable` with URL params (REQ-WEB-005). Forms reuse `SchemaForm` or the WP-509 config dialog where they fit, rather than new form plumbing. Edit actions are hidden or disabled below developer, reset actions below admin (REQ-WEB-004).

## Acceptance criteria
- [ ] AC4 (routes, rules, code lists) Routes, rules and code lists can each be created and edited end to end against the mock API, and the list shows the result ("CRUD").
- [ ] AC6 Route dry run uploads the sample to the presigned URL, calls `dryRunRoute` with the returned key, and shows outputs and issues (section 14 "dry run with a sample file", REQ-API-005).
- [ ] AC7 The which-rule-fires tester shows the winning rule, its score and every candidate with its score (REQ-PRT-011).
- [ ] AC8 Code list CSV import in both modes calls `importCodeListCsv` with the uploaded key. CSV export downloads a file whose header is the list's columns and whose rows equal all entries (REQ-CL-001).
- [ ] AC9 Counter reset is shown only to admins, needs the typed confirmation, and calls `resetCounter` (REQ-CNT-002).
- [ ] AC10 (Routes, Translations, Code lists, Counters and state) Operators and viewers see these config screens read-only, with no create, edit, delete or reset controls (REQ-WEB-004).
- [ ] AC11 (Routes, Translations, Code lists, Counters and state) Every one of these screens and forms passes axe with no serious or critical violations in light and dark themes, and every form is usable by keyboard with labelled fields and announced errors (REQ-WEB-007).
- [ ] AC12 Each per-item path above opens its item against the mock API: editable for Developer and above, read-only for operators and viewers (Q-151, Q-147), a not-found state for an unknown id, and axe-clean in light and dark themes. A trace node link from WP-520 to a partner and a channel lands on that item's page in e2e (REQ-WEB-004, REQ-WEB-007).

## Test plan
- Component tests with mocked GraphQL for routes, rules, code lists and counters (AC6 to AC10), including a dry run result with issues, an `AMBIGUOUS_TRANSLATION` error on save, and a multi-page `entries` export.
- Playwright e2e against `pnpm api:mock` for AC4, AC6 and AC11, intercepting the presigned PUT to the mock upload URL.
- Test names carry ids, for example `REQ-PRT-011 tester shows the winning rule and every candidate`.

## Out of scope
- Everything WP-509 delivers: `SchemaForm`, Partners, Channels and the shared pieces (reuse them, do not rebuild them).
- Grammar editor (WP-510), mapping studio (WP-511) and admin screens (WP-512).
- Real resolvers for these screens (WP-502, WP-503, WP-505).
- API or schema changes, and any edit to `apps/api/schema.graphql`. Delete controls appear only where the schema has a mutation (Q-074). A screen element the schema cannot serve is left out and listed in the PR follow-ups.

## Size
The four screens reuse the WP-509 pieces, but Routes and Code lists carry their own editors. If the diff will clearly exceed about 1,500 changed lines, deliver Routes and Translations first (AC4 for routes and rules, AC6, AC7, and AC10, AC11 for those two screens), then stop and report, so the planner can split Code lists and Counters and state into a follow-up.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
