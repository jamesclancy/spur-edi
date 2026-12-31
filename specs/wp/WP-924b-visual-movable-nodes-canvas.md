# WP-924b: Visual mapper drag and drop 4: movable nodes, part 2 (the canvas)
Phase: P9 · Packages: apps/web (node dragging, nudge controls, Reset layout, layout warning, Viewer display; journeys), docs/guide/mappings/visual.md · Depends on: WP-924
Requirements: REQ-WEB-025 (new), REQ-WEB-015, REQ-WEB-004, REQ-WEB-007 (WCAG 2.2 AA, including 2.5.7 Dragging Movements), REQ-SCR-011; section 14 "Mapping studio behaviour"; section 17 end-to-end layer; Q-1170 (decided 2026-12-31); spec owner's decision of 2026-12-31 (drag and drop in the visual mapper)

## Goal
A Developer drags canvas nodes to tidy the layout, and the positions are saved in the script's layout
block (WP-924). Moving a node is a draft change like any other: it marks the draft unsaved, shows in
the Code tab and in "diff to published", and saving still runs the test cases. Nodes with no stored
position take the computed layout. "Reset layout" removes the block. A block that cannot be used shows
a visible warning and the computed layout, and never breaks the Visual tab. Viewers see the stored
layout but cannot move nodes. Moving a node has a single-pointer alternative with no drag and a
keyboard alternative, and each move is announced.

## Inputs
- WP-924's `graph.positions`, `layoutWarning`, `nodeKey`, `setPositions`, `resetPositions`.
- `apps/web/src/lib/mappings/canvas.ts` (computed `position`), `canvas-a11y.ts` (`SHORTCUTS`),
  `mapping-canvas.tsx` (`nodesDraggable={false}`, the roving tab stop, `disableKeyboardA11y`, WP-921's
  step grip), `mapping-visual.tsx` and `mapping-studio.tsx` (one draft, unsaved guard, save and
  publish dialogs), `apps/web/src/lib/mappings/diff.ts`.

## Deliverables
1. `graphToCanvas` places each node at its stored position when its key has one, else at the computed
   one; stored positions never change step numbers or focus order.
2. Dragging a node body moves it (React Flow `nodesDraggable` for editors, snapped to a grid); the
   drop applies `setPositions` through the same `onChange` as every canvas edit, once per drag (not per
   pixel). WP-921's step grip still starts a reorder; the two never start from the same control.
3. Single-pointer and keyboard alternative (WCAG 2.5.7, REQ-WEB-007): Shift+arrow keys move the
   focused node one grid step (listed in `SHORTCUTS` and the help dialog); a "Move node" control on
   the focused node has four arrow buttons that do the same with clicks or taps. "Reset layout" is a
   button beside the canvas controls, with a confirm step since it is a draft change.
4. The layout warning: when `layoutWarning` is set, a notice above the canvas says the saved layout is
   ignored and why, and that the next node move or Reset rewrites it; the canvas uses the computed
   layout. The Code tab shows the block and lets it be edited like any other text.
5. Announcements: the status line says "Moved node Step 4, output field: header · orderDate" after a
   drag or nudge settles, "Layout reset" after a reset, and the warning once when the tab opens.
6. Viewers (REQ-WEB-004): the stored layout is shown; no dragging, nudge controls or Reset.
7. `docs/guide/mappings/visual.md`: a "Tidying the layout" section: positions are saved in a
   `spur-layout` comment at the end of the script, shared with everyone and kept with each version and
   in config bundles; moving nodes is a change you save and publish; the runtime ignores the comment;
   what the warning means; how to reset.

## Acceptance criteria
- [ ] AC1 A drag, a nudge and a reset each change only the block's lines of the draft, mark the draft
  unsaved, and appear in the Code tab and in the publish dialog's diff; saving runs the test cases and
  publishing still requires them to pass (component tests; REQ-WEB-025, REQ-SCR-011).
- [ ] AC2 Opening the Visual tab and saving without moving a node gives no diff to published, with and
  without a block (WP-835 AC2 holds).
- [ ] AC3 Stored positions survive a reload, tab switches, publishing and opening the published
  version, and edits that keep a node's key; a node without a stored position takes the computed
  layout (component tests).
- [ ] AC4 A malformed or hand-edited block shows the warning and the computed layout, and the Visual
  tab, the test cases and publishing still work; editing the block in the Code tab updates the canvas
  after the debounce (component tests).
- [ ] AC5 Single-pointer and keyboard: every node can be moved with the "Move node" buttons and with
  Shift+arrows; each move and reset is announced once; the help dialog and the guide's keyboard table
  equal `SHORTCUTS` (component tests; REQ-WEB-007, WCAG 2.5.7).
- [ ] AC6 Viewers see the stored positions and get no drag, nudge or Reset (component test,
  REQ-WEB-004).
- [ ] AC7 Playwright journeys: drag a node, save and publish, reopen the published version and see the
  node where it was left with the change in the version diff; nudge one by keyboard only; reset; open a
  script with a hand-edited block and see the warning; a Viewer sees the layout and cannot move nodes.
  axe reports no serious or critical issue with the "Move node" control and the warning shown, in light
  and dark themes.

## Test plan
Component tests of placement, dragging, nudging, reset, the warning and Viewer mode; Playwright
journeys and axe in both themes.

## Out of scope
Changes to the block format or keys (WP-924); automatic layout beyond today's computed layout; groups
or frames; per-user layouts.

## Frozen contracts
None.

## New dependencies
None.

## Size
About 900 to 1,300 changed lines.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
