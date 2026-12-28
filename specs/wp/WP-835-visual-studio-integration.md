# WP-835: Visual mapper 6: studio integration (Code and Visual tabs over one draft)
Phase: P8 · Packages: apps/web (mapping studio tabs, sync with Monaco, unsaved-change handling, parser worker) · Depends on: WP-831, WP-834, WP-528
Requirements: REQ-WEB-015; section 14 "Mapping studio behaviour"; docs/spikes/visual-mapping.md; P8 backlog entry 7; REQ-WEB-004, REQ-SCR-011; section 14 mapping studio (tests on save, diff to published, publish); Q-970

## Goal
The mapping studio has Code and Visual tabs over one draft. Switching tabs parses or prints through the
span-preserving printer; edits in either tab mark the draft unsaved; save runs the test cases as today;
"diff to published" shows only real changes. Viewers see the canvas read-only. The parser and
`typescript` load in a worker only when the Visual tab first opens.

## Inputs
WP-831 printer, WP-834 canvas, the studio (WP-511, WP-528), Q-970.

## Deliverables
1. Tabs and a single draft source of truth (the script text); the graph derived on open and after code
   edits (debounced); a parse failure shows the Visual tab as unavailable with the reason, never loses
   text.
2. Unsaved-change guard across tabs and navigation.
3. Viewer mode: canvas read-only, no edit operations offered.
4. Worker and lazy chunk for the parser.

## Acceptance criteria
- [ ] AC1 An edit on the canvas appears in the Code tab, and an edit in the Code tab appears on the
  canvas after the debounce, with one draft and no lost keystrokes.
- [ ] AC2 Saving from the Visual tab without changes produces no diff to published for each WP-207
  sample (span preservation, REQ-WEB-015).
- [ ] AC3 A script the parser cannot read (syntax error) keeps the Code tab working and shows why the
  Visual tab is unavailable.
- [ ] AC4 Viewers can open the Visual tab and cannot change anything (REQ-WEB-004).
- [ ] AC5 Pages other than the mapping studio do not load the parser chunk (bundle test), and the studio
  loads it only when the Visual tab opens (Q-970).
- [ ] AC6 Publishing still requires every test case to pass (REQ-SCR-011).

## Test plan
Component tests; bundle analysis test; Playwright smoke of switching tabs.

## Out of scope
Keyboard editing of the graph and the full journeys (WP-836).

## Frozen contracts
None.

## Size
About 1,000 to 1,300 changed lines.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
