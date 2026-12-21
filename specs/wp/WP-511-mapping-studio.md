# WP-511: Mapping studio
Phase: P5 · Packages: apps/web (mapping routes), packages/ui · Depends on: WP-506, WP-510, WP-007, WP-206
Requirements: REQ-SCR-001, REQ-SCR-008, REQ-SCR-010, REQ-SCR-011, REQ-GRM-013, REQ-GRM-015, REQ-GRM-016, REQ-GRM-017, REQ-GRM-018, REQ-WEB-004, REQ-WEB-007, REQ-API-005; section 14 "Mapping studio behaviour" and screen Mapping studio; section 15 role matrix

## Goal
Developers write and test mappings in the console. The studio has three panes: the input tree with grammar field names, a Monaco code editor with the mapping SDK types and grammar-generated types (completion, type errors, hover documentation), and the output. Test cases run on save against the draft. Failing cases show a structural diff, and runtime errors highlight the source line. The studio shows history and the diff to the published version. Publishing shows that diff and is blocked while any case fails, unless an admin gives a recorded override reason. Everything runs against the mock API.

## Inputs
- Section 10 (SDK contract, REQ-SCR-001, 008, 010, 011), section 14 (Mapping studio row and behaviour, grammar hints), section 9 (REQ-GRM-013, 015 to 018), section 13 (`mappings`, `mapping`, `saveMappingDraft`, `upsertMappingTestCase`, `testMapping`, `publishMapping`, `grammars`, `grammar`, `parseSample`, `createUpload`), section 15.
- WP-007: `packages/mapping-sdk/index.d.ts` (loaded into Monaco as an extra lib). WP-206: grammar-to-TypeScript generator with JSDoc documentation (run in the browser on grammar bodies, or as Q-077 decides).
- WP-506: shell, typed documents, `RoleGate`, Playwright and axe setup. WP-510: tree component (reused for input and output trees).
- Open: Q-016 (`ctxFixture` shape), Q-073 (uploads), Q-077 (studio data the frozen schema does not expose: test-case input and expected keys, the output tree, and the usage warnings).

## Deliverables
Routes under `apps/web/app/t/[tenant]/config/mappings/`:
- List of mappings with from and to message types, current version and draft state. "New mapping" opens the studio with a `defineMapping` skeleton for the chosen from and to types.
- Studio `/config/mappings/[id]`, three resizable panes:
  - Input: the input tree with grammar field names and titles, from `parseSample` on the selected test case's input or an uploaded sample (as Q-077 decides).
  - Code: Monaco TypeScript with the SDK `index.d.ts` and the grammar-generated types for the mapping's from and to message types, which augment `MessageTypes` (REQ-GRM-013). Wrong paths and fields show type errors. Completion lists paths and fields with their documentation (REQ-GRM-018).
  - Output: the output tree or rendered output of the selected case, or its structural diff against the expected output (as Q-077 decides).
- Grammar hints (section 14): hovering a node in the input or output tree, or a path or field in the code, shows title, usage, description, example, code meanings and partner notes, with the layer each note came from (REQ-GRM-015 to 018).
- Save: `saveMappingDraft`. Compile `UserError`s become editor markers at file, line and column (REQ-SCR-001). On successful save, `testMapping(draft: true)` runs and the case list updates (section 14 "Test cases run on save").
- Test cases panel: list with pass or fail. Add and edit a case (name, input upload, expected upload, `ctxFixture` JSON) through `createUpload` and `upsertMappingTestCase`. A failing case shows its structural diff. A runtime error highlights the TypeScript line and column from `ScriptError` (REQ-SCR-008, REQ-SCR-011).
- Usage warnings (section 14): the mapping never sets an output field marked `usage: required`, or reads an input field marked `not-used`. Shown as Q-077 decides.
- History: `versions` with version, status, notes, author and time. A side-by-side diff between any version and the draft. "Diff to published" uses `currentVersion`.
- Publish dialog: shows the diff from the current published version, runs the tests, and enables Publish only when all pass. An admin can enter an override reason when cases fail, and developers cannot. Calls `publishMapping` with notes and `overrideReason` (REQ-SCR-011). Published versions are read-only (REQ-SCR-010).
- `?line=<n>` in the URL (linked from the Errors screen, WP-507) moves the cursor to that line.
- Edit, test and publish controls are hidden or disabled below developer, and override below admin (REQ-WEB-004).

## Acceptance criteria
- [ ] AC1 With the mock grammars for `ORDERS_D96A` and a JSON target, the editor shows a type error for a wrong path or field and none for valid ones. Completion lists grammar paths with titles. Hover shows title, usage, description, example and code meanings (REQ-GRM-013, REQ-GRM-018).
- [ ] AC2 Hovering a node in the input tree shows the same documentation, including partner notes and their layer (REQ-GRM-015 to 017).
- [ ] AC3 Saving calls `saveMappingDraft` and then `testMapping(draft: true)`. A compile `UserError` becomes a marker at its line and column (REQ-SCR-001, section 14).
- [ ] AC4 A failing case shows a structural diff. A case with a `ScriptError` highlights that TypeScript line (REQ-SCR-008, REQ-SCR-011).
- [ ] AC5 The publish dialog shows the diff from the published version. With a failing case, Publish is disabled for a developer. An admin can publish with a non-empty override reason, which is passed to `publishMapping` (REQ-SCR-011).
- [ ] AC6 History lists every version, and a diff between any version and the draft renders. Published versions open read-only (REQ-SCR-010).
- [ ] AC7 Adding a test case uploads input and expected files to presigned URLs and calls `upsertMappingTestCase` with the returned keys and the `ctxFixture` JSON (REQ-API-005).
- [ ] AC8 The usage warnings appear as Q-077 decides. If Q-077 is still open when this package is built, the warnings are left out and listed as a follow-up in the PR.
- [ ] AC9 Opening `/config/mappings/[id]?line=12` puts the cursor on line 12.
- [ ] AC10 Operators and viewers see the studio read-only with no save, test-case edit, run or publish controls (REQ-WEB-004, section 15).
- [ ] AC11 The studio passes axe with no serious or critical violations in light and dark themes. Panes, case list and dialogs are usable by keyboard (REQ-WEB-007).

## Test plan
- Component tests for the type-loading setup (SDK lib plus generated types) and hover content with mock grammars (AC1, AC2).
- Playwright e2e against `pnpm api:mock` for AC3 to AC7, AC9 to AC11.
- Test names carry ids, for example `REQ-SCR-011 publish disabled while a case fails`.

## Out of scope
- Compiling, running or diffing mappings in the browser beyond type-checking. The API does those (WP-503).
- Shared `@lib/*` module editing, which the schema does not expose.
- API or schema changes (Q-077 would need a CR).

## Size
If the diff will clearly exceed about 1,500 changed lines, deliver the editor with types, save, tests and publish first (AC1, AC3 to AC5, AC10, AC11), then stop and report, so the planner can split history, hints in trees and warnings into a follow-up.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
