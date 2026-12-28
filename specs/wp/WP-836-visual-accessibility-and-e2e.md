# WP-836: Visual mapper 7: keyboard editing, accessibility and end-to-end journeys
Phase: P8 · Packages: apps/web (keyboard operations, accessible names, Playwright journeys) · Depends on: WP-835
Requirements: REQ-WEB-015; section 14 "Mapping studio behaviour"; docs/spikes/visual-mapping.md; P8 backlog entry 7; REQ-WEB-007; section 17 end-to-end layer

## Goal
Everything the canvas does with a mouse can be done from the keyboard, the canvas has accessible names
and announcements, and Playwright journeys build the section 10 example visually from a blank mapping and
publish it.

## Inputs
WP-835's studio; React Flow's keyboard and accessibility options; the WCAG 2.2 AA rule (REQ-WEB-007).

## Deliverables
1. Keyboard: move focus between nodes in step order, open a node's form, "map selected input field to
   selected output field" as a command, delete and move steps with shortcuts listed in a help dialog.
2. Accessible names for nodes and edges (kind, path, step number); live-region announcements for edits.
3. Playwright journeys: build the section 10 example visually and publish; edit one mapping line of a
   WP-207 sample visually and see its tests pass; a viewer opens the canvas read-only.

## Acceptance criteria
- [ ] AC1 The section 10 example can be built from a blank mapping using only the keyboard, and its test
  cases pass (Playwright, keyboard only).
- [ ] AC2 axe reports no serious or critical issue on the studio with the Visual tab open, in light and
  dark themes (REQ-WEB-007).
- [ ] AC3 Screen-reader names of nodes state kind, path and step number (unit test of the name builder).
- [ ] AC4 The three journeys pass on the local stack.

## Test plan
Playwright journeys; axe checks; unit tests.

## Out of scope
New canvas features.

## Frozen contracts
None.

## Size
About 800 to 1,100 changed lines.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
