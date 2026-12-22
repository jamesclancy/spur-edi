# WP-516: Grammar publish and reference page
Phase: P5 · Packages: apps/web (grammar routes), packages/ui · Depends on: WP-510
Requirements: REQ-GRM-015, REQ-GRM-017, REQ-GRM-019, REQ-WEB-004, REQ-WEB-007; section 14 screen Grammars (publish); section 15 role matrix

## Goal
The rest of the grammar screens. Developers publish a grammar draft after a confirmation, and the published version then opens read-only. Each grammar version also has a generated reference page for its message type, to share with partners and onboard mappers (REQ-GRM-019, assigned to the grammar screens by Q-030 point 3). The page lists every node and field of the resolved structure with its documentation and the layer each note came from. It prints cleanly and downloads as one self-contained HTML file. Both reuse what WP-510 built: the editor, the pure tree model over the WP-102 resolver, and the sanitised Markdown model. Everything runs against the mock API. This package was split out of WP-510 after PR #47 (WP-510 AC6, AC9, AC10, and the parts of AC7 and AC8 for the publish control and the reference page); the criterion numbers below are the WP-510 ones.

## Inputs
- Section 9 (REQ-GRM-015, 017, 019), section 14 Grammars row, section 13 (`grammar`, `publishGrammar`, `GrammarPayload`, `Grammar`, `UserError`), section 15 ("Edit grammars, mappings, code lists; publish": Admin and Developer only).
- WP-510 (PR #47), under `apps/web/src/`:
  - `components/grammars/grammar-editor.tsx` (editor page, read-only handling for shared packs and published versions, `useCan('editGrammar')` role checks) and `grammar-tree.tsx`;
  - `lib/grammars/tree.ts`: the pure tree model, resolved through the WP-102 resolver over the grammar and its API `extends` chain, with the layer of each documentation property;
  - `lib/grammars/documents.ts` (typed grammar operations);
  - `packages/ui/src/markdown.tsx`: `parseMarkdown` (sanitised model: only http, https and mailto links, cut at 4,000 characters) and its React renderer;
  - test fixtures `apps/web/test/fixtures/grammars.ts` (overlay fixtures on the `packages/grammar-packs` ORDERS D.96A sample, `ORDERS_GLOBEX` over `ORDERS_D96A`) and the e2e pattern in `apps/web/e2e/grammars.spec.ts`, which answers the grammar operations with `page.route` because the WP-008 mock grammar bodies are placeholders.
- WP-506: shell, typed documents, `RoleGate`, Playwright and axe setup.
- Decided: Q-151 (grammar screens open to every member, read-only below Developer, shown in navigation). `/config/grammars/[id]` already exists.
- Decided: Q-030 point 3 (REQ-GRM-019 belongs to the grammar screens), Q-170 (Publish is disabled while the editor has unsaved changes, with a hint to save first; nothing is saved implicitly).
- No new dependency.

## Deliverables
Under `apps/web/src/app/t/[tenant]/config/grammars/` and `apps/web/src/components/grammars/`, next to the WP-510 files:
- Publish: a "Publish" control in the grammar editor for drafts, which opens a confirmation dialog and then calls `publishGrammar`. A returned `UserError` is shown in the dialog. On success the editor shows the published version and becomes read-only for it, with the WP-510 "New draft" action. The control is hidden or disabled below developer, and absent for shared packs and published versions (REQ-WEB-004).
- Reference page `/config/grammars/[id]/reference` (REQ-GRM-019): generated in the browser from the same resolved structure and documentation fields as the tree preview (`lib/grammars/tree.ts`), for one grammar version (one message type). It lists the message's title and description, then every node in structure order with id, title and usage, and every field with type, length, code list, description and example, code meanings, and partner notes with the layer each came from (REQ-GRM-015 to 017). Markdown is rendered sanitised from the `parseMarkdown` model, as in the tree. A print-friendly layout, and a "Download" action that saves the same page as one self-contained HTML file, named after the message type and grammar version. The generator is a pure function from the resolved tree model to an HTML string (for example `lib/grammars/reference.ts`), so the page and the download share it. Open to every role that can view grammars, including shared packs. The editor links to it.

## Acceptance criteria
- [ ] AC6 Publish asks for confirmation, calls `publishGrammar`, and the editor becomes read-only for that version.
- [ ] AC7 (the publish control) Shared packs and published versions show no publish control for anyone. Operators and viewers see no publish control (REQ-WEB-004, section 15).
- [ ] AC8 (the reference page and the publish dialog) The reference page and the publish dialog pass axe with no serious or critical violations in light and dark themes (REQ-WEB-007).
- [ ] AC9 The reference page for a grammar that extends a shared pack shows every node and field of the merged structure in order, with the documentation fields listed above and each note's layer. Its content matches the tree preview for the same version (REQ-GRM-019, REQ-GRM-017).
- [ ] AC10 "Download" saves one self-contained HTML file (no external scripts, styles or requests) with the same content. A `<script>` or `javascript:` link in a description is neither executed nor linked in the page or the file (REQ-GRM-019, REQ-GRM-015).

## Test plan
- Unit tests for the reference page generator on the WP-510 overlay fixtures, including a hostile description, plus a check that the downloaded HTML has no external references (AC9, AC10). A test that the page lists the same nodes, fields and layers as the tree model for the same version (AC9).
- Component tests for the publish dialog with mocked GraphQL: confirmation, the `publishGrammar` call, a `UserError`, and the read-only state after success (AC6, AC7).
- Playwright e2e against `pnpm api:mock`, answering grammar operations with `page.route` and the WP-510 fixtures as `apps/web/e2e/grammars.spec.ts` does: publish (AC6), role and read-only checks (AC7), axe on the reference page and publish dialog in both themes (AC8), opening and downloading the reference page (AC9, AC10).
- Test names carry ids, for example `REQ-GRM-019 reference page lists every node of the merged structure`.

## Out of scope
- Everything WP-510 delivers: list, editor, tree preview, parse sample (reuse them, do not rebuild them).
- Richer mock grammar bodies and `parseSample` issues in the WP-008 fixtures (`packages/graphql`), the PR #47 follow-up. The WP-510 test fixtures with `page.route` cover these tests.
- Markdown output and server-side or CLI generation of reference pages; REQ-GRM-019 allows HTML or Markdown, and this package delivers HTML.
- The real `publishGrammar` resolver (WP-503). API or schema changes.

## Size
Publish is one dialog, and the reference page is one pure generator plus a route, both on WP-510 pieces. Expected well under about 1,500 changed lines. If it will clearly exceed that, deliver publish and the reference page with its generator first (AC6, AC7, AC9, and AC8 for those), then stop and report, so the planner can split the download (AC10) into a follow-up.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
