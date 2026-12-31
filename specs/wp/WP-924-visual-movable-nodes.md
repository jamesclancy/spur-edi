# WP-924: Visual mapper drag and drop 4: movable nodes
Phase: P9 · Packages: apps/web (node dragging, stable node keys, per-user layout storage, nudge controls, reset; journeys) · Depends on: WP-921, WP-923
Requirements: REQ-WEB-025 (new), REQ-WEB-015, REQ-WEB-004, REQ-WEB-007 (WCAG 2.2 AA, including 2.5.7 Dragging Movements); section 14 "Mapping studio behaviour"; section 15 (no secrets or payload content in the browser); section 17 end-to-end layer; Q-1170 (where positions live; planned around its recommended reading); Q-968 (per-user browser storage precedent); spec owner's decision of 2026-12-31 (drag and drop in the visual mapper)

## Goal
A Developer drags canvas nodes to tidy the layout. Moving a node changes only where it is drawn: it
never edits the graph, the script or the draft, never marks the draft unsaved and never runs the test
cases. Following Q-1170's recommended reading, positions are kept in the user's own browser storage,
per user, tenant, mapping and version, and nodes with no stored position take the computed layout as
today. A "Reset layout" action goes back to the computed layout. Moving a node has a single-pointer
alternative with no drag and a keyboard alternative, and each move is announced.

If the spec owner decides Q-1170 differently, this package is re-planned before it is built: option
(a) adds a span-preserving comment block to `packages/mapping-graph`, and option (c) needs CR-156
first.

## Inputs
- `apps/web/src/lib/mappings/canvas.ts` (`graphToCanvas`, `CanvasNode.id` and `position`, the
  column and row layout, `NODE_WIDTH`, `NODE_HEIGHT`), `canvas-a11y.ts`, `mapping-canvas.tsx`
  (`nodesDraggable={false}`, the roving tab stop, `disableKeyboardA11y`), WP-921's step grip (which
  starts a step reorder, not a node move).
- `apps/web/src/lib/config/new-from-model-runner.ts` (`progressKey`, `ProgressStorage`): the existing
  per-user `localStorage` pattern (Q-968).
- Q-1170.

## Deliverables
1. Stable node keys: a `layoutKey` for each canvas node from its kind, its label and its occurrence
   among nodes with the same kind and label, so a node keeps its position across edits that do not
   change those (step ids shift when steps move, so `CanvasNode.id` is not used). Keys are stored as
   hashes, so the storage holds no script text, paths or values.
2. Layout storage in `apps/web/src/lib/mappings/`: one entry per user, tenant, mapping and version
   (`draft` for the draft, which starts from the layout of the version it was opened from), read and
   written through a small storage port so tests use memory; entries validated with Zod on read, a
   bad entry ignored and removed; the size limit and eviction of Q-1170's decision; no request to the
   API.
3. Dragging a node body moves it (React Flow `nodesDraggable` for editors, positions snapped to a
   grid); WP-921's step grip still starts a reorder, and the two never start from the same control.
4. Single-pointer and keyboard alternative (WCAG 2.5.7, REQ-WEB-007): Shift+arrow keys move the
   focused node one grid step (listed in `SHORTCUTS` and the help dialog); a "Move node" control on
   the focused node has four arrow buttons that do the same with clicks or taps. "Reset layout" is a
   button beside the canvas controls.
5. Announcements: the status line says "Moved node Step 4, output field: header · orderDate" after a
   drag or nudge settles (not on every pixel), and "Layout reset" after a reset.
6. Viewers (REQ-WEB-004, Q-1170): read-only as Q-1170 decides; under the recommended reading they
   cannot move nodes and see the computed layout.
7. `docs/guide/mappings/visual.md`: a "Tidying the layout" section: positions are kept in this browser
   only, for you, per mapping version; they are not part of the mapping, its versions or config
   bundles; how to reset.

## Acceptance criteria
- [ ] AC1 Dragging, nudging and resetting nodes leaves the draft text byte-identical, the draft not
  unsaved and the test cases not run (component tests; REQ-WEB-025, REQ-WEB-015).
- [ ] AC2 Positions survive a reload, tab switches and edits that keep a node's kind, label and
  occurrence; a node without a stored position takes the computed layout; Reset restores the computed
  layout and removes the entry (component tests with the memory port).
- [ ] AC3 Entries are keyed by user, tenant, mapping and version, so another user, tenant, mapping or
  version never sees them; an entry that fails validation is ignored and removed; the stored value
  holds only hashed keys and numbers (unit tests).
- [ ] AC4 Property (fast-check): for generated scripts and random node moves interleaved with random
  canvas edits of WP-921 to WP-923, the printed script is exactly what the same edits print without
  the moves (moves never change behaviour or bytes).
- [ ] AC5 Single-pointer and keyboard: every node can be moved with the "Move node" buttons and with
  Shift+arrows; each move and reset is announced once; the help dialog and the guide's keyboard table
  equal `SHORTCUTS` (component tests; REQ-WEB-007, WCAG 2.5.7).
- [ ] AC6 Playwright journeys: drag a node, reload, and see it where it was left; nudge one by
  keyboard only; reset; a Viewer cannot move nodes. axe reports no serious or critical issue with
  the "Move node" control shown, in light and dark themes.

## Test plan
Unit tests for `layoutKey`, the storage port, validation and eviction; the move property; component
tests of dragging, nudging and reset; Playwright journeys and axe.

## Out of scope
Sharing layouts between users or browsers; storing positions in the script or on the server (Q-1170
options (a) and (c)); automatic layout changes beyond today's computed layout; groups or frames.

## Frozen contracts
None under the recommended reading. Option (c) of Q-1170 would change `packages/db/schema` and
`apps/api/schema.graphql` and needs CR-156 before any work.

## New dependencies
None.

## Size
About 1,000 to 1,400 changed lines.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
