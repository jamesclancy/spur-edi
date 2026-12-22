# WP-511: Mapping studio
Phase: P5 · Packages: specs/cr (step 1, done: CR-027); apps/web (mapping routes), packages/ui · Depends on: WP-506, WP-510, WP-513, WP-517, WP-007, WP-206, WP-525
Requirements: REQ-SCR-001, REQ-SCR-008, REQ-SCR-010, REQ-SCR-011, REQ-GRM-013, REQ-GRM-015, REQ-GRM-016, REQ-GRM-017, REQ-GRM-018, REQ-WEB-004, REQ-WEB-007, REQ-API-005; section 14 "Mapping studio behaviour" and screen Mapping studio; section 15 role matrix

## Goal
Developers write and test mappings in the console. The studio has three panes: the input tree with grammar field names, a Monaco code editor with the mapping SDK types and grammar-generated types (completion, type errors, hover documentation), and the output. Test cases run on save against the draft. Failing cases show a structural diff, and runtime errors highlight the source line. The studio shows history and the diff to the published version. Publishing shows that diff and is blocked while any case fails, unless an admin gives a recorded override reason. Everything runs against the mock API. The first step is a change request on the GraphQL schema for the studio data it cannot read today (Q-077).

## Inputs
- Section 10 (SDK contract, REQ-SCR-001, 008, 010, 011), section 14 (Mapping studio row and behaviour, grammar hints), section 9 (REQ-GRM-013, 015 to 018), section 13 (`mappings`, `mapping`, `saveMappingDraft`, `upsertMappingTestCase`, `testMapping`, `publishMapping`, `grammars`, `grammar`, `parseSample`, `createUpload`), section 15.
- WP-007: `packages/mapping-sdk/index.d.ts` (loaded into Monaco as an extra lib). WP-206: grammar-to-TypeScript generator with JSDoc documentation (run in the browser on grammar bodies from `grammar(id)`; if it cannot run in the browser, raise a CR for a field returning the generated declarations).
- WP-506: shell, typed documents, `RoleGate`, Playwright and axe setup. WP-510: tree component (reused for input and output trees).
- Open: Q-016 (`ctxFixture` shape).
- Decided: Q-073 (uploads), Q-077 (approved in principle: the CR in step 1), Q-230 (2026-12-22: TypeScript shows no documentation for string-literal paths and fields under the frozen SDK, so hover and completion text comes from WP-206's `pathDocs`, `fieldDocs` and `listCompletions` through Monaco providers).
- CR-020 (`MappingVersion.mapping`, delivered by WP-519): links from monitoring open `/config/mappings/[mappingId]?version=<n>`, optionally with `line`.
- Q-069: `@monaco-editor/react` is allowed, subject to the section 17 license gate.

## Deliverables
- **Step 1, change request (Q-077).** Before writing any code, write `specs/cr/CR-xxx.md` (next free number, format of CR-001) on `apps/api/schema.graphql`, adding exactly:
  - `MappingTestCase.inputDownloadUrl` and `MappingTestCase.expectedDownloadUrl`: presigned GET URLs for the case's input and expected files, each resolution audited (as `Artifact.downloadUrl`, REQ-API-005, REQ-SEC-008);
  - `MappingTestCaseResult.output: JSON`: the output the mapping produced for the case;
  - `MappingTestReport.warnings: [ValidationIssue!]!`: the section 14 usage warnings (an output field marked `usage: required` never set, an input field marked `not-used` read).
  Open the PR with only the CR, label it `factory:blocked`, and stop. Work resumes on the same package once the spec owner approves the CR and the schema is updated. The CR notes that the real resolvers for these fields belong in the WP-503 area and need a follow-up package.
- **Step 1 is done.** CR-027 was approved on 2026-12-22. WP-525 adds the four fields to the schema and the mock sources (fixture URLs, outputs and warnings), so the studio runs against `pnpm api:mock`. This package resumes at the deliverables below and does not edit packages/graphql.
Routes under `apps/web/app/t/[tenant]/config/mappings/`:
- List of mappings with from and to message types, current version and draft state. "New mapping" opens the studio with a `defineMapping` skeleton for the chosen from and to types.
- Studio `/config/mappings/[id]`, three resizable panes:
  - Input: the input tree with grammar field names and titles, from the selected test case's input (fetched through `inputDownloadUrl`, uploaded with `createUpload(SAMPLE)`, and parsed with `parseSample`) or from a sample uploaded in the studio.
  - Code: Monaco TypeScript with the SDK `index.d.ts` and the grammar-generated types for the mapping's from and to message types, which augment `MessageTypes` (REQ-GRM-013). Wrong paths and fields show type errors. Completion lists paths and fields with their documentation (REQ-GRM-018).
  - Output: the selected case's produced output from `MappingTestCaseResult.output` as a tree, or its structural `diff` against the expected output, or its `ScriptError`. The expected file opens through `expectedDownloadUrl`.
- Monaco hover and completion providers (Q-230): registered for the mapping's TypeScript model, they find the path or field string literal under the cursor (or being typed) in a `Doc` or `DocNode` call, decide from the receiver whether it belongs to the `from` or `to` message type, and answer from WP-206's `pathDocs`, `fieldDocs` and `listCompletions`. Hover shows title, usage, description, example, code meanings and the overlay layer. Completion items carry the same documentation. Type errors still come from the generated declarations.
- Grammar hints (section 14): hovering a node in the input or output tree, or a path or field in the code, shows title, usage, description, example, code meanings and partner notes, with the layer each note came from (REQ-GRM-015 to 018).
- Save: `saveMappingDraft`. Compile `UserError`s become editor markers at file, line and column (REQ-SCR-001). On successful save, `testMapping(draft: true)` runs and the case list updates (section 14 "Test cases run on save").
- Test cases panel: list with pass or fail. Add and edit a case (name, input upload, expected upload, `ctxFixture` JSON) through `createUpload` and `upsertMappingTestCase`. A failing case shows its structural diff. A runtime error highlights the TypeScript line and column from `ScriptError` (REQ-SCR-008, REQ-SCR-011).
- Usage warnings (section 14): the mapping never sets an output field marked `usage: required`, or reads an input field marked `not-used`. Shown from `MappingTestReport.warnings` after each test run, each with its path, next to the case list.
- History: `versions` with version, status, notes, author and time. A side-by-side diff between any version and the draft. "Diff to published" uses `currentVersion`.
- Publish dialog: shows the diff from the current published version, runs the tests, and enables Publish only when all pass. An admin can enter an override reason when cases fail, and developers cannot. Calls `publishMapping` with notes and `overrideReason` (REQ-SCR-011). Published versions are read-only (REQ-SCR-010).
- `?line=<n>` in the URL (linked from the Errors screen, WP-507) moves the cursor to that line.
- Edit, test and publish controls are hidden or disabled below developer, and override below admin (REQ-WEB-004).

## Acceptance criteria
- [x] AC0 Step 1: the Q-077 change request, CR-027, was raised in PR #112 and approved on 2026-12-22. WP-525 applies it.
- [x] AC1 With the mock grammars for `ORDERS_D96A` and a JSON target, the editor shows a type error for a wrong path or field and none for valid ones. Completion lists grammar paths with titles. Hover shows title, usage, description, example and code meanings (REQ-GRM-013, REQ-GRM-018).
- [ ] AC2 Hovering a node in the input tree shows the same documentation, including partner notes and their layer (REQ-GRM-015 to 017).
- [x] AC3 Saving calls `saveMappingDraft` and then `testMapping(draft: true)`. A compile `UserError` becomes a marker at its line and column (REQ-SCR-001, section 14).
- [x] AC4 A failing case shows a structural diff. A case with a `ScriptError` highlights that TypeScript line (REQ-SCR-008, REQ-SCR-011).
- [x] AC5 The publish dialog shows the diff from the published version. With a failing case, Publish is disabled for a developer. An admin can publish with a non-empty override reason, which is passed to `publishMapping` (REQ-SCR-011).
- [ ] AC6 History lists every version, and a diff between any version and the draft renders. Published versions open read-only (REQ-SCR-010).
- [ ] AC7 Adding a test case uploads input and expected files to presigned URLs and calls `upsertMappingTestCase` with the returned keys and the `ctxFixture` JSON (REQ-API-005).
- [ ] AC8 With a mock report carrying a `required` output field never set and a `not-used` input field read, both warnings appear with their paths after the test run, and disappear when the next report has none (section 14, Q-077).
- [ ] AC9 Opening `/config/mappings/[id]?line=12` puts the cursor on line 12. Opening `/config/mappings/[id]?version=3&line=12` opens version 3 (read-only when published, REQ-SCR-010) with the cursor on line 12; an unknown version falls back to the draft with a notice (CR-020).
- [x] AC10 Operators and viewers see the studio read-only with no save, test-case edit, run or publish controls (REQ-WEB-004, section 15).
- [x] AC11 The studio passes axe with no serious or critical violations in light and dark themes. Panes, case list and dialogs are usable by keyboard (REQ-WEB-007).
- [ ] AC12 Selecting a test case shows its input tree (from `inputDownloadUrl` through `parseSample`) in the input pane and its produced `output` as a tree in the output pane. A failing case can switch the output pane to its diff (section 14, Q-077).
- [x] AC13 In the code pane, hovering the path literal in `inn.one('SG25/LIN')` and the field literal in `lin.get('1082')` shows the grammar title, usage, description, example and code meanings from WP-206's `pathDocs` and `fieldDocs`, including the layer of an overlay note. Triggering completion inside `inn.all('SG25/')` lists the next steps from `listCompletions` with their titles. A literal of the `to` document is answered from the `to` grammar (REQ-GRM-018, Q-230).

## Test plan
- Component tests for the type-loading setup (SDK lib plus generated types) and hover content with mock grammars (AC1, AC2), and for the Monaco hover and completion providers over WP-206's lookup (AC13).
- Playwright e2e against `pnpm api:mock` for AC3 to AC12.
- Test names carry ids, for example `REQ-SCR-011 publish disabled while a case fails`.

## Out of scope
- Compiling, running or diffing mappings in the browser beyond type-checking. The API does those (WP-503).
- Shared `@lib/*` module editing, which the schema does not expose.
- API or schema changes beyond the step 1 CR. Real resolvers for the Q-077 fields (a follow-up in the WP-503 area once the CR is approved).

## Split (2026-12-22)
The first tranche (AC1, AC3 to AC5, AC10, AC11, AC13) shipped in #120 and #121. As the Size
section below planned, the rest moves to **WP-528**: AC2, AC6 to AC9, AC12, "New mapping", and
field completion with documentation. Their criteria stay listed here for reference, and WP-528
owns them.

## Size
Step 1 is a small, CR-only change. After approval, if the diff will clearly exceed about 1,500 changed lines, deliver the editor with types, save, tests and publish first (AC1, AC3 to AC5, AC10, AC11, AC13), then stop and report, so the planner can split history, hints in trees and warnings into a follow-up.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
