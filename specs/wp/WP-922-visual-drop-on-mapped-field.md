# WP-922: Visual mapper drag and drop 2: drop on a mapped field (replace or combine, with a confirm step)
Phase: P9 · Packages: packages/mapping-graph (replace and combine options of the write edit), apps/web (confirm dialog for canvas drops, connections, the map command and the "Add a mapping line" form; journeys) · Depends on: WP-921
Requirements: REQ-WEB-024 (new), REQ-WEB-015, REQ-WEB-004, REQ-WEB-007 (WCAG 2.2 AA, including 2.5.7 Dragging Movements); section 14 "Mapping studio behaviour"; section 17 property and end-to-end layers; Q-1011 (decided), Q-1171 (decided 2026-12-31: both combine forms); spec owner's decision of 2026-12-31 (drag and drop in the visual mapper)

## Goal
Today, dropping an input field on an output field that a step already sets silently replaces that
field's value (Q-1011, joining the write of the node's step). After this package, a drop, a
connection from a read handle, the canvas's map command and the "Add a mapping line" form all stop
before changing a mapped field and ask: **Replace** the current value, or **Combine** it with the
new one (as Q-1171 defines), or Cancel. The dialog shows the current value, the new value and the
line the choice will print, and says when the current value holds an order-bound call that replacing
would remove. Nothing changes until the user confirms. A drop on a field that no step sets yet works
as today, with no dialog.

## Inputs
- `packages/mapping-graph/src/edit.ts`: `addWrite` (with `write`, the step of the node dropped on),
  `joinWrite`, `withField`, `setKey`, the "holds other fields" refusals, `hiddenIn`; `nodes.ts`
  (`orEmpty`, `templateRaw`); `order.ts` (`orderUses`).
- `apps/web/src/lib/mappings/canvas.ts` (`dropWrite`, `connectWrite`, `writeField`),
  `canvas-forms.ts` (`mappingLineEdit`), `mapping-canvas.tsx` (`onDropField`, `onConnect`, `addLine`,
  the map command), WP-921's announcements.
- Q-1011 and its review rounds; Q-1171.

## Deliverables
1. In `packages/mapping-graph`: `writeState(graph, { scope, to, write? })` says whether the target
   field is mapped in that write and returns its current value; `addWrite` takes
   `mode: 'replace' | 'combine'` (with Q-1171's combine form and its options) and refuses a mapped
   field when no mode is given, so no caller can replace a value silently. Replace keeps today's
   behaviour (the field's value replaced in the write of the node's step); combine builds one of the
   two forms Q-1171 decided: "Use the first that is present", `current ?? new`, or "Join as text",
   `` `${current ?? ''}<separator>${new ?? ''}` `` with a separator the user types (default one
   space, may be empty, escaped as template text). Both use only expression kinds the graph models,
   so the result is not a code node and moves stay on.
2. A confirm dialog in `apps/web` used by every path that writes a field: drop from a grammar pane,
   connection from a read handle, the map command (M) and the "Add a mapping line" form. It names the
   field and step, shows the current value, the new value and the printed line for the chosen
   option, warns when replacing removes an order-bound call (counter, state read) from the current
   value, and has Replace, Combine and Cancel. Focus goes to the dialog and back to the drop target or
   form on close; Escape cancels.
3. The existing refusals stay: a field whose own value holds other fields, a write that passes its
   fields as an expression, a name not visible at the write, more than one output document. A refusal
   is shown before the dialog, never after a choice.
4. Announcements: the status line says "BGM · 1004 is already mapped in step 3: choose replace or
   combine", then the result or "Not changed".
5. `docs/guide/mappings/visual.md`: a "Dropping on a mapped field" section with an example of each
   choice and what it prints.

## Acceptance criteria
- [ ] AC1 Dropping, connecting, pressing M or submitting the form onto a mapped field opens the
  dialog and changes nothing until confirmed; Cancel leaves the draft byte-identical (component
  tests for all four paths; REQ-WEB-024).
- [ ] AC2 Replace prints the same line today's join prints for that drop (Q-1011 regression tests
  kept), and combine prints the expression of Q-1171; both compile and the draft's test cases run on
  save (unit and component tests).
- [ ] AC3 `addWrite` without a mode refuses a mapped field with a reason, and every caller in
  `apps/web` passes a mode only after the dialog (unit test; a grep-style test that no caller passes
  a mode without the dialog's result).
- [ ] AC4 The dialog warns when replacing removes a counter call or a state read, naming it, and the
  printed order of every other order-bound call is unchanged (unit test with `orderUses`).
- [ ] AC5 Property (fast-check, in the WP-830 generate-and-compare job): for generated scripts and
  random drops of fields, variables and context values onto mapped fields with either choice, the
  printed script compiles, every step other than the target write is byte-identical, the steps keep
  their order, and the outputs of runs on generated inputs differ from the original's only in the
  target field (a replace that removes an order-bound call is excluded here and covered by AC4).
  1,000 cases in CI, wired for 100,000 nightly.
- [ ] AC6 A drop on a field no step sets yet shows no dialog and prints what it prints today.
- [ ] AC7 Single-pointer and keyboard (REQ-WEB-007, WCAG 2.5.7): the form and the M command reach the
  same dialog without dragging; the dialog is fully keyboard operable, its choices are radio buttons
  with the printed line as their description, and each step is announced.
- [ ] AC8 Playwright journeys: drop a field on a mapped field and replace it, then combine another,
  save and see the test cases run; do the same with the form by keyboard only; cancel and see no
  change; a Viewer gets no drop and no dialog. axe reports no serious or critical issue with the
  dialog open, in light and dark themes.

## Test plan
Unit tests in `edit.test.ts` for `writeState`, both modes and every refusal; the drop property; component
tests of the dialog and the four paths; Playwright journeys and axe.

## Out of scope
Combining more than two values at once; combining across two different writes; any combine form
beyond Q-1171's decision; function nodes (WP-923).

## Frozen contracts
None.

## New dependencies
None.

## Size
About 1,200 to 1,600 changed lines.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
