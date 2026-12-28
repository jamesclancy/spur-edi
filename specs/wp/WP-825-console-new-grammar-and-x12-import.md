# WP-825: Console "New grammar" action with X12 import in the browser
Phase: P8 · Packages: apps/web (grammar list, new grammar dialog, `lib/grammars`) · Depends on: WP-824, WP-510, WP-516
Requirements: REQ-WEB-011, REQ-GRM-020, REQ-WEB-004, REQ-WEB-007; ADR-012; P7 backlog entry of 2026-12-26 ("the console has no 'New grammar' action"); P8 backlog entry 1

## Goal
The grammar list has a "New grammar" action for Developers and Admins: a blank grammar for an editype
and message type, a copy of an existing grammar, or an X12 template imported in the browser. Each saves
a draft through `saveGrammarDraft` and opens the grammar editor; the template file never leaves the
browser.

## Inputs
`apps/web/src/components/grammars/grammar-list.tsx`, `grammar-editor.tsx`,
`apps/web/src/lib/grammars/documents.ts` (`saveGrammarDraft`); `importX12Definition` from
`@spur/grammar` (browser-safe: no I/O, REQ-CON-002).

## Deliverables
1. Dialog with three choices; message type and version fields with the server's validation messages.
2. X12 import: file picker, parse in the browser, problems listed by row; on success, save as a draft.
3. Copy: from any grammar the user can read, to a new message type or version.

## Acceptance criteria
- [ ] AC1 A Developer creates a blank grammar and lands in the editor with a saved draft (REQ-WEB-011).
- [ ] AC2 Importing an invented X12 template fixture saves a draft whose body equals the CLI's output for
  the same file (REQ-GRM-020); the network log shows no upload of the file (only the
  `saveGrammarDraft` call with the generated body).
- [ ] AC3 A broken template shows its problems by row and saves nothing.
- [ ] AC4 Viewers and Operators do not see the action (REQ-WEB-004).
- [ ] AC5 Playwright journey: import, edit, parse a sample, publish; axe finds no serious issue
  (REQ-WEB-007).

## Test plan
Component tests; one Playwright journey on the local stack with invented fixtures.

## Out of scope
EDIFACT directory packs (WP-826).

## Frozen contracts
None.

## Size
About 700 to 900 changed lines.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
