# WP-510: Grammar editor
Phase: P5 · Packages: apps/web (grammar routes), packages/ui · Depends on: WP-506, WP-006, WP-102
Requirements: REQ-GRM-001, REQ-GRM-002, REQ-GRM-004, REQ-GRM-015, REQ-GRM-017, REQ-GRM-019, REQ-WEB-004, REQ-WEB-007, REQ-API-005; section 14 screen Grammars; section 15 role matrix

## Goal
Developers browse shared grammar packs and tenant grammars, and edit tenant grammars as YAML in Monaco with live validation against the frozen grammar JSON Schema. A tree preview shows the structure with documentation. They can parse an uploaded sample against the draft and publish it. For overlays (`extends`), the editor shows which layer each documentation note came from. Each grammar also has a generated reference page for its message type, to share with partners and onboard mappers (REQ-GRM-019, assigned here by Q-030 point 3). Everything runs against the mock API.

## Inputs
- Section 9 (REQ-GRM-001, 002, 004, 015, 016, 017, 019), section 14 Grammars row, section 13 (`grammars`, `grammar`, `saveGrammarDraft`, `publishGrammar`, `parseSample`, `createUpload`, `Grammar`, `ParseResult`, `ValidationIssue`), section 15.
- WP-006: `packages/grammar/schema/grammar.v1.json` and grammar types. WP-102: overlay resolver (pure, no I/O, usable in the browser).
- WP-506: shell, typed documents, `DataTable`, `RoleGate`, Playwright and axe setup.
- Monaco Editor (ADR-009) through `@monaco-editor/react`, with `monaco-yaml` (and `yaml`) for YAML schema validation and completion (Q-069, each subject to the section 17 license gate).
- Decided: Q-030 point 3 (REQ-GRM-019 belongs here), Q-069 (dependencies), Q-073 (uploads).

## Deliverables
Routes under `apps/web/app/t/[tenant]/config/grammars/`:
- List: shared packs and tenant grammars, filtered by editype and search, with status, version and `shared` flag. Shared packs are read-only.
- Editor `/config/grammars/[id]`: Monaco with YAML, JSON Schema validation and completion from `grammar.v1.json` (REQ-GRM-001). Markers show the schema path. "New draft" from a published grammar, or "extend" a shared pack (sets `extendsId`). Save calls `saveGrammarDraft` with the YAML parsed to JSON. Server `UserError` paths become editor markers.
- Tree preview: the resolved structure (after overlays, with the WP-102 resolver over the grammar and its `extends` chain) as a collapsible tree. Each node shows id, title, usage, and fields with type, length and code list. Descriptions render as sanitised Markdown up to 4,000 characters (REQ-GRM-015).
- Layer attribution: for each documentation property in the tree, a badge names the layer it came from (base pack, or overlay grammar and version) (REQ-GRM-017).
- Parse sample: upload a file through `createUpload(SAMPLE)` and a presigned PUT, call `parseSample`, and show document count, the tree, and issues with code, severity, record id, path, field address, line and byte offset (REQ-GRM-004). Selecting an issue highlights the node in the tree.
- Publish: `publishGrammar` with a confirmation. Published versions are read-only.
- Reference page `/config/grammars/[id]/reference` (REQ-GRM-019): generated in the browser from the same resolved structure and documentation fields as the tree preview, for one grammar version (one message type). It lists the message's title and description, then every node in structure order with id, title and usage, and every field with type, length, code list, description and example, code meanings, and partner notes with the layer each came from (REQ-GRM-015 to 017). Markdown is rendered sanitised, as in the tree. A print-friendly layout, and a "Download" action that saves the same page as one self-contained HTML file, named after the message type and grammar version. The generator is a pure function from resolved grammar to HTML string, so the page and the download share it. Open to every role that can view grammars, including shared packs.
- Edit, save, parse and publish controls are hidden or disabled below developer (REQ-WEB-004).

## Acceptance criteria
- [ ] AC1 Typing YAML that breaks `grammar.v1.json` shows an editor marker at the offending line with the schema path. Fixing it clears the marker. Completion offers schema property names (REQ-GRM-001).
- [ ] AC2 Save sends the parsed body to `saveGrammarDraft`. A returned `UserError` with a `body` path appears as a marker on the matching YAML node.
- [ ] AC3 The tree preview for a grammar that extends a shared pack shows the merged structure (records replaced by id, structure replaced whole, per REQ-GRM-002). Each documentation note shows the layer it came from (REQ-GRM-017).
- [ ] AC4 Markdown descriptions render sanitised: a `<script>` or `javascript:` link in a description is not executed or linked (REQ-GRM-015).
- [ ] AC5 Parse sample uploads to the presigned URL, calls `parseSample` with the returned key, and lists issues with every REQ-GRM-004 field the result carries. Selecting one highlights its node (REQ-GRM-004, REQ-API-005).
- [ ] AC6 Publish asks for confirmation, calls `publishGrammar`, and the editor becomes read-only for that version.
- [ ] AC7 Shared packs and published versions open read-only for everyone. Operators and viewers see no edit, save, parse or publish controls (REQ-WEB-004, section 15).
- [ ] AC8 The list, editor, tree and reference page pass axe with no serious or critical violations in light and dark themes. The tree is navigable by keyboard (REQ-WEB-007).
- [ ] AC9 The reference page for a grammar that extends a shared pack shows every node and field of the merged structure in order, with the documentation fields listed above and each note's layer. Its content matches the tree preview for the same version (REQ-GRM-019, REQ-GRM-017).
- [ ] AC10 "Download" saves one self-contained HTML file (no external scripts, styles or requests) with the same content. A `<script>` or `javascript:` link in a description is neither executed nor linked in the page or the file (REQ-GRM-019, REQ-GRM-015).

## Test plan
- Component tests for the tree preview with overlay fixtures from `packages/grammar-packs` samples (AC3, AC4).
- Unit tests for the reference page generator on the same overlay fixtures, including a hostile description, plus a check that the downloaded HTML has no external references (AC9, AC10).
- Playwright e2e against `pnpm api:mock` for AC1, AC2, AC5 to AC8, and opening and downloading the reference page (AC9, AC10).
- Test names carry ids, for example `REQ-GRM-017 overlay note shows its layer`.

## Out of scope
- Grammar-generated TypeScript types and the mapping studio (WP-206, WP-511).
- Markdown output and server-side or CLI generation of reference pages; REQ-GRM-019 allows HTML or Markdown, and this package delivers HTML.
- API or schema changes.

## Size
If the diff will clearly exceed about 1,500 changed lines, deliver the list, editor, tree and parse sample first (AC1 to AC5, AC7, AC8 for those screens), then stop and report, so the planner can split publish and the reference page (AC6, AC9, AC10) into a follow-up.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
