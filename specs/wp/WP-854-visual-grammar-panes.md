# WP-854: Visual mapper: mount the grammar panes in the Visual tab
Phase: P8 · Packages: apps/web (Visual tab layout, grammar panes wiring, filter editor access; journeys), docs/guide/mappings/visual.md · Depends on: WP-832, WP-833, WP-835, WP-922, WP-924b
Requirements: REQ-WEB-015, REQ-WEB-004, REQ-WEB-007, REQ-WEB-024, REQ-GRM-015 to REQ-GRM-018; section 14 "Mapping studio behaviour" (three panes: input tree, editor, output tree); spec owner's request of 2027-01-01

## Goal
WP-832 built the input and output grammar tree panes and the qualifier filter editor, and WP-833
lists "WP-832's panes" as its drag source, but nothing mounts them: the Visual tab shows only the
canvas, so a user cannot browse the grammars' fields, cannot map a field the script does not already
use, and a new, empty mapping has nothing to drag. After this package the Visual tab shows the input
grammar pane left of the canvas and the output grammar pane right of it, built from the grammars the
studio loads. Fields drag from the input pane onto output fields on the canvas or in the output pane,
through the same edit path (and WP-922's replace-or-combine confirm) as every other write. There is a
keyboard path that needs no drag, Viewers and Operators browse the panes read-only, the filter editor
is reachable from the input pane, and the panes collapse on narrow screens.

## Inputs
- `apps/web/src/components/mappings/grammar-pane.tsx`, `filter-editor.tsx`,
  `apps/web/src/lib/mappings/handles.ts` (`graphRefs`, `requiredMarkers`, `HANDLE_MIME`),
  `filters.ts` (`lastStep`), tested in `apps/web/test/grammar-handles.test.tsx` (WP-832).
- `apps/web/src/components/mappings/mapping-canvas.tsx` (`onDropField`, the map command, the "Add a
  mapping line" form state, `useWriteChoice`) and `mapping-visual.tsx` (WP-833, WP-835, WP-922,
  WP-924b); `apps/web/src/lib/mappings/canvas.ts` (`dropRequest`, `fieldRequest`, `fieldOptions`).
- `apps/web/src/lib/mappings/types.ts` (`mappingSkeleton`, the empty mapping).

## Deliverables
1. The canvas lays out three columns on wide screens: the input grammar pane, the canvas, the output
   grammar pane, each pane built from `grammars.from` and `grammars.to` with the graph's references
   (used paths and required markers).
2. Drops: an input pane field dropped on an output field node of the canvas (as today) or on an
   output field of the output pane adds a mapping line through `write` (WP-922 dialog when mapped).
   A pane drop goes where a drop on the field's canvas node would (its top-level node, else its
   only node, inside a loop); an unset field joins the one write of its record, in a loop if only a
   loop writes it, else a new top-level write; a field or record set in more than one step is
   refused with a message naming the canvas node or the form. M after selecting in the panes uses
   the same scope.
3. Keyboard: selecting a field in the input pane chooses the input field, selecting one in the output
   pane chooses the output field, and M in either pane maps them (the map command's path).
4. Read-only mode (no `onChange`): the panes are shown for browsing, with no drag handles and no drop
   targets.
5. The filter editor opens below the input pane for the selected input segment or field; "Apply
   filter" fills the "Only where" filter of the next mapping line.
6. Each pane is a disclosure. While the Visual tab is open the studio's mapping column takes the full
   width, with the test cases and output below it and a toggle to keep them beside it. The layout
   follows the canvas area's width: beside the canvas (14 rem panes) from 880 px, so at 1280 px
   and 1920 px screens; below it side by side (input left, output right) from 480 px; stacked
   below it, starting closed, under 480 px.
7. `docs/guide/mappings/visual.md` describes the panes, dragging from them, the keyboard path and the
   filter editor.

## Acceptance criteria
- [ ] AC1 The Visual tab shows the input pane before (left of) the canvas and the output pane after
  (right of) it on 1280 px and 1920 px screens, built from the studio's grammars (component and
  Playwright tests; REQ-WEB-015, section 14).
- [ ] AC2 Dragging an input pane field onto a canvas output field, or onto an output pane field, adds
  a write step through the same edit path; a mapped field opens WP-922's replace-or-combine dialog
  first (component tests; REQ-WEB-024).
- [ ] AC3 From an empty mapping (`mappingSkeleton`), a drop on an output pane field adds a mapping
  line that reads the input field (component test).
- [ ] AC4 Required output fields are marked in the output pane and the marker clears when a write
  sets them (component test; REQ-GRM-015).
- [ ] AC5 Keyboard path: select in the input pane, select in the output pane, press M: the line is
  added (component test; REQ-WEB-007, WCAG 2.5.7).
- [ ] AC6 Viewers and Operators (read-only canvas) see the panes with no drag and no drop (component
  test; REQ-WEB-004).
- [ ] AC7 The filter editor is reachable from the input pane and fills the next line's filter
  (component test).
- [ ] AC8 The panes move below the canvas when the canvas area is too narrow for three columns, and
  start closed when only one column fits (component test).
- [ ] AC9 axe reports no serious or critical issue with the panes shown, in light and dark themes
  (component test and the existing Playwright axe run of the Visual tab; REQ-WEB-007).
- [ ] AC10 Playwright: from an empty mapping, drag a field from the input pane onto the output pane
  and see the line in the Code tab.

## Test plan
Component tests in `apps/web/test/mapping-visual-panes.test.tsx`; a Playwright test in
`apps/web/e2e/mappings-visual.spec.ts`.

## Out of scope
Changes to the panes' tree behaviour, the filter editor's syntax, the canvas's edit operations or
the graph library.

## Frozen contracts
None.

## New dependencies
None.

## Size
About 600 to 900 changed lines.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
