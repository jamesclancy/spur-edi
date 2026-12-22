# WP-528: Mapping studio, part 2 (history, test cases, warnings, input pane, links)
Phase: P5 · Packages: apps/web (mapping routes), packages/ui · Depends on: WP-511, WP-525
Requirements: REQ-GRM-015, REQ-GRM-016, REQ-GRM-017, REQ-GRM-018, REQ-SCR-010, REQ-SCR-011, REQ-API-005, REQ-WEB-004, REQ-WEB-007; section 14 "Mapping studio behaviour" and screen Mapping studio; CR-020, CR-027; Q-077, Q-236

## Goal
Finish the mapping studio that WP-511 started. WP-511 shipped the editor with types, hover and completion, save, tests, publish and role gating (#120, #121). This package adds the rest of the studio WP-511 specifies:
- the input pane from a test case's file;
- grammar hints on tree nodes;
- history and version diffs;
- adding and editing test cases;
- usage warnings;
- `?line` and `?version` links;
- "New mapping";
- field completion with documentation.

## Inputs
- WP-511 (its Deliverables and AC2, AC6 to AC9, AC12): the full behaviour. This package owns those criteria.
- The code WP-511 shipped: `apps/web/src/components/mappings/`, `apps/web/src/lib/mappings/`, the studio route, `apps/web/e2e/mappings.spec.ts`.
- WP-525 / CR-027: `inputDownloadUrl`, `expectedDownloadUrl`, `output` and `warnings`, served by the mock with `MOCK_TEST_FILES`. Nothing serves the `payloads.mock.invalid` URLs; the e2e serves them with a Playwright route.
- CR-020 (`MappingVersion.mapping`) and WP-507's Errors screen links (`?line=`, `?version=`).
- Q-236 (open): where compile errors without a position are placed. Keep WP-511's `SPEC-Q-236` reading.

## Deliverables
- **Input pane (AC12):**
  - Selecting a test case fetches its input through `inputDownloadUrl`, uploads it with `createUpload(SAMPLE)`, parses it with `parseSample`, and shows the tree with grammar field names and titles.
  - A sample can also be uploaded in the studio.
  - The output pane shows the case's `output` as a tree, and a failing case can switch to its diff. The expected file opens through `expectedDownloadUrl`.
- **Grammar hints (AC2):** hovering a node in the input or output tree shows title, usage, description, example, code meanings and partner notes, each with the layer it came from.
- **History (AC6):**
  - `versions` with version, status, notes, author and time.
  - A side-by-side diff between any version and the draft.
  - Published versions open read-only.
- **Test cases (AC7):** add and edit a case (name, input upload, expected upload, `ctxFixture` JSON) through `createUpload` and `upsertMappingTestCase`. Validate the fixture JSON before sending.
- **Usage warnings (AC8):** shown from `MappingTestReport.warnings` after each run, each with its path, next to the case list.
- **Links (AC9):**
  - `?line=<n>` moves the cursor.
  - `?version=<n>&line=<n>` opens that version, read-only when published.
  - An unknown version falls back to the draft with a notice.
- **New mapping:** opens the studio with a `defineMapping` skeleton for the chosen from and to types.
- **Field completion:** completion inside a field literal lists the fields of the node's record, with their documentation, from WP-206's lookup.

## Acceptance criteria
- [ ] AC1 WP-511 AC2: hovering an input tree node shows the documentation, including partner notes and their layer (REQ-GRM-015 to 017).
- [ ] AC2 WP-511 AC6: history lists every version, a diff between any version and the draft renders, and published versions open read-only (REQ-SCR-010).
- [ ] AC3 WP-511 AC7: adding a test case uploads both files to presigned URLs and calls `upsertMappingTestCase` with the returned keys and the `ctxFixture` JSON. Invalid fixture JSON is refused before sending (REQ-API-005).
- [ ] AC4 WP-511 AC8: both usage warnings appear with their paths after a run whose report carries them, and disappear when the next report has none (section 14, Q-077).
- [ ] AC5 WP-511 AC9: the `?line` and `?version` behaviour, including the unknown-version notice (CR-020).
- [ ] AC6 WP-511 AC12: selecting a case shows its input tree and its output tree; a failing case switches to its diff (section 14, Q-077).
- [ ] AC7 "New mapping" creates a draft from the skeleton for the chosen types, and field completion inside `lin.get('')` lists the record's fields with titles (REQ-GRM-018).
- [ ] AC8 Operators and viewers see none of the new edit controls; the new panes and dialogs pass axe in light and dark themes and work by keyboard (REQ-WEB-004, REQ-WEB-007).

## Test plan
- Component tests with explicit roles. Add e2e cases to `apps/web/e2e/mappings.spec.ts`, with a Playwright route serving `MOCK_TEST_FILES`. Run the e2e locally through podman; CI has no web e2e job.
- Test names carry ids, for example `REQ-SCR-010 a published version opens read-only`.

## Out of scope
- Real resolvers, including server-side enforcement of the publish override (WP-503 AC7, AC8).
- Any schema change. If one is needed, write a CR and stop.

## Size
About 1,200 to 1,800 changed lines. If it will clearly exceed about 1,500, ship AC2, AC3, AC6 and AC8 first as one PR, and stack the rest as a second.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
