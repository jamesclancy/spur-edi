# WP-510: Grammar editor
Phase: P5 · Packages: apps/web (grammar routes), packages/ui · Depends on: WP-506, WP-006, WP-102
Requirements: REQ-GRM-001, REQ-GRM-002, REQ-GRM-004, REQ-GRM-015, REQ-GRM-017, REQ-WEB-004, REQ-WEB-007, REQ-API-005 (REQ-GRM-019 moved to WP-516); section 14 screen Grammars (publish moved to WP-516); section 15 role matrix

## Goal
Developers browse shared grammar packs and tenant grammars, and edit tenant grammars as YAML in Monaco with live validation against the frozen grammar JSON Schema. A tree preview shows the structure with documentation. They can parse an uploaded sample against the draft. For overlays (`extends`), the editor shows which layer each documentation note came from. Everything runs against the mock API.

Split on 2026-12-21 after PR #47, per this package's Size rule: publish (AC6) and the generated reference page with its download (REQ-GRM-019, AC9, AC10) moved to WP-516, with their deliverables and the parts of AC7 and AC8 for the publish control and the reference page. Criterion numbers are kept; the moved ones are marked, and shared criteria name what stays.

## Inputs
- Section 9 (REQ-GRM-001, 002, 004, 015, 016, 017), section 14 Grammars row, section 13 (`grammars`, `grammar`, `saveGrammarDraft`, `parseSample`, `createUpload`, `Grammar`, `ParseResult`, `ValidationIssue`), section 15.
- WP-006: `packages/grammar/schema/grammar.v1.json` and grammar types. WP-102: overlay resolver (pure, no I/O, usable in the browser).
- WP-506: shell, typed documents, `DataTable`, `RoleGate`, Playwright and axe setup.
- Monaco Editor (ADR-009) through `@monaco-editor/react`, with `monaco-yaml` (and `yaml`) for YAML schema validation and completion (Q-069, each subject to the section 17 license gate).
- Decided: Q-069 (dependencies), Q-073 (uploads). Q-030 point 3 (REQ-GRM-019) now applies to WP-516.

## Deliverables
Routes under `apps/web/app/t/[tenant]/config/grammars/`:
- List: shared packs and tenant grammars, filtered by editype and search, with status, version and `shared` flag. Shared packs are read-only.
- Editor `/config/grammars/[id]`: Monaco with YAML, JSON Schema validation and completion from `grammar.v1.json` (REQ-GRM-001). Markers show the schema path. "New draft" from a published grammar, or "extend" a shared pack (sets `extendsId`). Save calls `saveGrammarDraft` with the YAML parsed to JSON. Server `UserError` paths become editor markers.
- Tree preview: the resolved structure (after overlays, with the WP-102 resolver over the grammar and its `extends` chain) as a collapsible tree. Each node shows id, title, usage, and fields with type, length and code list. Descriptions render as sanitised Markdown up to 4,000 characters (REQ-GRM-015).
- Layer attribution: for each documentation property in the tree, a badge names the layer it came from (base pack, or overlay grammar and version) (REQ-GRM-017).
- Parse sample: upload a file through `createUpload(SAMPLE)` and a presigned PUT, call `parseSample`, and show document count, the tree, and issues with code, severity, record id, path, field address, line and byte offset (REQ-GRM-004). Selecting an issue highlights the node in the tree.
- **Moved to WP-516:** Publish (`publishGrammar` with a confirmation, then read-only) and the reference page `/config/grammars/[id]/reference` with its print layout and self-contained HTML download (REQ-GRM-019). The pure tree model (`lib/grammars/tree.ts`) and `parseMarkdown` built here are reused by WP-516.
- Edit, save and parse controls are hidden or disabled below developer (REQ-WEB-004).

## Acceptance criteria
- [ ] AC1 Typing YAML that breaks `grammar.v1.json` shows an editor marker at the offending line with the schema path. Fixing it clears the marker. Completion offers schema property names (REQ-GRM-001).
- [ ] AC2 Save sends the parsed body to `saveGrammarDraft`. A returned `UserError` with a `body` path appears as a marker on the matching YAML node.
- [ ] AC3 The tree preview for a grammar that extends a shared pack shows the merged structure (records replaced by id, structure replaced whole, per REQ-GRM-002). Each documentation note shows the layer it came from (REQ-GRM-017).
- [ ] AC4 Markdown descriptions render sanitised: a `<script>` or `javascript:` link in a description is not executed or linked (REQ-GRM-015).
- [ ] AC5 Parse sample uploads to the presigned URL, calls `parseSample` with the returned key, and lists issues with every REQ-GRM-004 field the result carries. Selecting one highlights its node (REQ-GRM-004, REQ-API-005).
- AC6 Moved to WP-516.
- [ ] AC7 (edit, save and parse controls; the publish control moved to WP-516) Shared packs and published versions open read-only for everyone. Operators and viewers see no edit, save, parse or publish controls (REQ-WEB-004, section 15).
- [ ] AC8 (list, editor and tree; the reference page moved to WP-516) The list, editor, tree and reference page pass axe with no serious or critical violations in light and dark themes. The tree is navigable by keyboard (REQ-WEB-007).
- AC9 Moved to WP-516.
- AC10 Moved to WP-516.

## Test plan
- Component tests for the tree preview with overlay fixtures from `packages/grammar-packs` samples (AC3, AC4).
- Playwright e2e against `pnpm api:mock` for AC1, AC2, AC5, AC7, AC8.
- Test names carry ids, for example `REQ-GRM-017 overlay note shows its layer`.

## Out of scope
- Publish and the reference page with its download (WP-516).
- Grammar-generated TypeScript types and the mapping studio (WP-206, WP-511).
- API or schema changes.

## Size
This package delivers the list, editor, tree preview and parse sample. It was split after PR #47: publish and the reference page are WP-516.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
