# WP-540: Console accessible names contain their visible text (Label in Name)
Phase: P5 · Packages: apps/web (`src/components/outbound-screen.tsx`, `src/components/mappings/mapping-history.tsx`, `src/components/grammars/grammar-tree.tsx`, any other component the sweep finds, `e2e/` specs and helpers, `e2e/journeys/2-a11y-audit.spec.ts`, `e2e/a11y-report.json` when regenerated) · Depends on: WP-510, WP-511, WP-512, WP-514
Requirements: REQ-WEB-007 (WCAG 2.2 AA, success criterion 2.5.3 Label in Name, light and dark themes); section 14 screens `/outbound`, `/config/mappings/[id]`, `/config/grammars/[id]`

Holdout fix for gate G5 (set C findings HB-3, HB-4 and HB-5), unambiguous.

## Goal
Every console control whose accessible name is set separately from its visible text has a name that contains that text, so speech-input users can say what they see. The three controls the holdout found (the Outbound row's resend-to-another-channel button, the mapping history's compare button, the grammar structure tree items) are fixed, and the console's own axe tests run the rule that caught them, `label-content-name-mismatch`, on every screen in both themes, so the same fault cannot return unseen.

## Inputs
- Why the console's tests missed it: axe-core 4.14 tags `label-content-name-mismatch` `wcag21a`, and every console axe call (`withTags(['wcag2a', 'wcag2aa', 'wcag21aa', 'wcag22aa'])` in the 13 specs under `apps/web/e2e/` and in `journeys/2-a11y-audit.spec.ts`) leaves out `wcag21a`. The holdout runner's `AUDIT_TAGS` (`tools/holdout-runner/src/console/browser.ts`) includes it.
- HB-3: `outbound-screen.tsx`, visible "Resend to…", `aria-label` "Resend <name> to another channel".
- HB-4: `mapping-history.tsx`, visible "Diff", `aria-label` "Compare version <n> with the draft"; rendered for read-only roles too.
- HB-5: `grammar-tree.tsx`, each `treeitem` has `aria-label` `<id> <title>` but its subtree shows the id, title, kind, occurrence, usage, documentation and fields.
- WCAG 2.2 SC 2.5.3 and its understanding document: the visible label text should be in the name, best at its start; extra context may follow.

## Deliverables
1. **Shared axe helper.** One helper in `apps/web/e2e/helpers.ts` (for example `axeBlocking(page, where)`) with the tags `wcag2a`, `wcag2aa`, `wcag21a`, `wcag21aa`, `wcag22aa` (the runner's set), failing on `serious` and `critical`, used by every existing axe call in `apps/web/e2e/` and by `journeys/2-a11y-audit.spec.ts`, so the console's tests and the holdout audit run the same rules.
2. **HB-3.** The resend-to-another-channel button's accessible name starts with its visible text, and the row stays identifiable: for example the visible text "Resend to…" with the name "Resend to… another channel: <name>", or a visible text and name that both read "Resend to another channel" with the row's file name added after it. The plain "Resend" and "Trace" controls keep working names.
3. **HB-4.** The compare button's name contains its visible text: for example visible "Diff" with name "Diff version <n> with the draft", or a visible "Compare" with "Compare version <n> with the draft". The same for the "Open" button if the sweep flags it. `aria-pressed` stays.
4. **HB-5.** A tree item's accessible name contains the text axe takes as its visible content, and still starts with the segment id and title. The builder picks the structure: for example the item is named by its header line through `aria-labelledby`, with documentation and fields moved out of the name's content into a region the item points to with `aria-describedby`, or shown in the selected item's detail panel. Keyboard behaviour (WAI-ARIA tree pattern of WP-510), selection, expansion and the grammar page's other tests are unchanged.
5. **Sweep.** With the helper in place, every console screen and dialog the existing specs and the a11y journey visit passes the rule in both themes, including read-only roles where the specs cover them. Every other violation the added `wcag21a` tag reveals is fixed in this package if it is in `apps/web`; anything outside it is listed in the PR as a follow-up.
6. **Report.** `e2e/a11y-report.json` is regenerated with the new tag list when the stack journey runs, and the PR says so.

## Acceptance criteria
- [ ] AC1 On `/outbound` with at least one row, as a role that may resend, axe with the shared helper reports no `label-content-name-mismatch`, in the light and the dark theme; the test also asserts the resend-to-another-channel button's accessible name contains its visible text (REQ-WEB-007, SC 2.5.3).
- [ ] AC2 On the mapping studio of a mapping with a published version and a draft, as an editor and as a read-only role, axe reports no `label-content-name-mismatch` with the version history visible and with a comparison open, in both themes; the compare button's name contains its visible text (REQ-WEB-007).
- [ ] AC3 On a grammar item page with the structure tree expanded at least two levels, axe reports no `label-content-name-mismatch` in both themes; each tree item's name starts with its segment id; Arrow, Home, End, Enter and Space behave as before (REQ-WEB-007).
- [ ] AC4 Every axe call in `apps/web/e2e/`, including the gate audit journey, goes through the shared helper with the `wcag21a` tag; a unit or lint-level check (for example a test that greps the e2e folder for `new AxeBuilder` outside the helper) keeps it that way (REQ-WEB-007).
- [ ] AC5 The full `apps/web` e2e suite and the a11y journey pass with the helper in both themes; no axe rule is disabled to make them pass (REQ-WEB-007).
- [ ] AC6 The changed controls are still found in the console's own specs by role and accessible name, with the specs updated where a name changed; no test id or CSS selector is added for them.

## Test plan
- Playwright e2e specs beside the existing ones (`documents-outbound-runs.spec.ts`, `mappings.spec.ts`, `grammars.spec.ts`) for AC1 to AC3, each looping over `light` and `dark`.
- Component tests (vitest) where the repo has them for the changed components, asserting the accessible name with Testing Library's `getByRole(..., { name })`.
- The a11y journey (`e2e-stack`) for AC5 and the report.
- Test names carry the ids, for example `REQ-WEB-007 SC 2.5.3 the outbound resend-to button's name contains its visible text in the dark theme`.

## Out of scope
- `tools/holdout-runner` (its audit tags are already right; WP-541 changes its audit of modal dialogs).
- Visual redesign of the screens beyond what a visible label change needs.
- Any frozen contract; none is involved.

## Size
About 300 to 700 changed lines with tests, depending on what the sweep finds. If the sweep finds more than fits, the three findings and the helper land here and the rest goes to a follow-up package named in the PR.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
