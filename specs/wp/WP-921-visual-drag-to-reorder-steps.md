# WP-921: Visual mapper drag and drop 1: drag to reorder steps
Phase: P9 · Packages: apps/web (mapping canvas step grip, step list drag, "Move to" menu, announcements, journeys), packages/mapping-graph (move targets helper, tests) · Depends on: WP-833, WP-834, WP-835, WP-836
Requirements: REQ-WEB-022 (new), REQ-WEB-015, REQ-WEB-004, REQ-WEB-007 (WCAG 2.2 AA, including 2.5.7 Dragging Movements); section 14 "Mapping studio behaviour"; section 17 property and end-to-end layers; Q-1011; spec owner's decision of 2026-12-31 (drag and drop in the visual mapper)

## Goal
A Developer reorders steps by dragging, on the canvas and in the step list. Dragging a step shows
where it may go, and drops land only on places the step list already offers: the same scope, never
past a step it depends on (a variable before its use), never past a `return` or `continue`, and never
across a step it cannot swap with without changing what a run does (`canMoveStep`, WP-833 AC4 and
WP-834 deliverable 3). When moves are off for the script (`movesOff`), dragging is off too and says
why. Every move goes through `moveStep` and the span-preserving printer, so the moved step keeps its
text and comments and every other step prints byte-identical. Dragging has a single-pointer
alternative that needs no drag and a keyboard alternative, and each move is announced.

## Inputs
- `packages/mapping-graph/src/edit.ts` (`moveStep`, `canMoveStep`, `moveBlocker`), `order.ts`
  (`movesOff`, `moveConflict`), `print.ts` with `original` (WP-831).
- `apps/web/src/lib/mappings/canvas.ts` (`graphToCanvas`, `CanvasStep.up` and `down`, node `at` and
  `scope`), `canvas-a11y.ts` (`SHORTCUTS`, `commandFor`, `nodeName`),
  `apps/web/src/components/mappings/mapping-canvas.tsx` (the `Card` node, the step list with its Up,
  Down and Remove buttons and focus following, the status line).
- `apps/web/e2e/journeys/10-visual-mapper.spec.ts` and `apps/web/e2e/mappings-visual.spec.ts`.
- `docs/guide/mappings/visual.md`.

## Deliverables
1. `moveTargets(graph, at)` in `packages/mapping-graph`: every index of the step's body that
   `canMoveStep` allows, plus, for each refused index, the reason `moveBlocker` gives. The canvas and
   the step list use it to mark valid drop places and to explain refused ones; no second copy of the
   move rule exists in `apps/web`.
2. Canvas: every step's nodes carry a step grip (the step number badge, a button named
   `Move step N`). Dragging the grip with a pointer highlights the nodes of the steps in the same
   scope it may take the place of, and dims the others; dropping on a highlighted node moves the
   step to that step's index. Dropping anywhere else changes nothing. React Flow's node dragging
   stays off in this package (`nodesDraggable={false}`); node positions are WP-924.
3. Step list: each row has a drag grip; dragging a row shows an insertion line only between rows of
   the same scope where the move is allowed, and a refused place shows the reason when hovered.
   Implemented with the browser's own pointer and drag events: no new dependency.
4. Single-pointer and keyboard alternatives (WCAG 2.5.7, REQ-WEB-007): the existing Up and Down
   buttons and Alt+Up and Alt+Down stay. Each row also gets a "Move to" menu button listing only the
   allowed positions ("Before step 4: …", "After step 7: …"), usable by one click or tap per choice
   and fully by keyboard; the same menu opens from a focused canvas node with a new shortcut, listed
   in `SHORTCUTS` and the help dialog. A row or grip being dragged can be cancelled with Escape.
5. Announcements: the status line (`role="status"`) says when a drag starts ("Moving step 5. N
   places allowed"), where a drop would land as the pointer or keyboard moves, the result ("Moved
   step 5 to step 2") and a refusal with its reason. Focus follows the moved step as the Up and Down
   buttons do today (WCAG 2.4.3).
6. Viewers (REQ-WEB-004): no grips, no "Move to" menu, no drop targets; dragging a node does nothing.
7. `docs/guide/mappings/visual.md`: a "Reordering steps" section (drag on the canvas and in the step
   list, which places are offered and why, "Move to", the new shortcut in the keyboard table, moves
   off for scripts with code).

## Acceptance criteria
- [ ] AC1 For each allowed index of each step of the section 10 example and the WP-207 samples whose
  moves are on, a canvas drop and a step-list drop produce exactly `moveStep(graph, at, to)`, and the
  printed script equals `printMapping(moved, { original })` with every unmoved step's text unchanged
  (component tests; REQ-WEB-022, REQ-WEB-015).
- [ ] AC2 No refused index is ever a drop target: for every step, the highlighted canvas nodes and
  step-list insertion lines are exactly `moveTargets`' allowed set, and a refused place reports the
  library's reason (unit and component tests).
- [ ] AC3 In a script for which `movesOff` returns a reason, no grip starts a drag, the "Move to"
  menu is disabled with that reason as its description, and the reason is announced on an attempt.
- [ ] AC4 Property (fast-check, in the WP-830 generate-and-compare job): for generated scripts and
  random drags to any offered target, the printed script compiles, the moved step's text and every
  other step's text are byte-identical to the original, and running the original and the reordered
  script in the sandbox on generated inputs gives equal outputs and errors (no behaviour reordered).
  1,000 cases in CI, wired for 100,000 nightly.
- [ ] AC5 Every drag has a single-pointer alternative with no drag ("Move to", Up, Down) and a
  keyboard alternative ("Move to" by keyboard, Alt+arrows, Escape cancels); each start, target,
  result and refusal is announced in the status line (component tests of the messages; REQ-WEB-007,
  WCAG 2.5.7).
- [ ] AC6 Playwright journeys on the local stack: drag a step on the canvas to an allowed place,
  save, and see the test cases run and pass; drag a step-list row; try a refused place and see the
  reason; do the same move with "Move to" by keyboard only; a Viewer sees no grips. axe reports no
  serious or critical issue with a drag in progress and with the "Move to" menu open, in light and
  dark themes.
- [ ] AC7 Saving after a drag runs the test cases as before, and saving without a move still gives
  no diff to published (WP-835 AC2 holds).
- [ ] AC8 `docs/guide/mappings/visual.md` describes reordering, and its keyboard table equals
  `SHORTCUTS` (a test compares them, as WP-836's help dialog does).

## Test plan
Unit tests for `moveTargets` against `canMoveStep`; extend `moves.test.ts`; the drag property in the
WP-830 property job; component tests of the grip, the step-list drag and the "Move to" menu with
pointer, keyboard and screen-reader messages; Playwright journeys and axe in both themes.

## Out of scope
Moving a step into or out of a loop, or to another scope (the step list's rule keeps moves within
one body); node positions (WP-924); changing which moves are allowed (the rule of WP-833 and WP-834
stays as it is).

## Frozen contracts
None. The script stays the only stored form.

## New dependencies
None. Drags use React Flow (ADR-009) and the browser's pointer and drag events.

## Size
About 1,300 to 1,700 changed lines.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
