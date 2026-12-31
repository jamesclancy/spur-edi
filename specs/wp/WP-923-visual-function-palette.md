# WP-923: Visual mapper drag and drop 3: function palette
Phase: P9 · Packages: packages/mapping-graph (wrap a value in a function), apps/web (palette, edge and output field drop targets, place mode, function form after a drop; journeys) · Depends on: WP-922
Requirements: REQ-WEB-023 (new), REQ-WEB-015, REQ-WEB-004, REQ-WEB-007 (WCAG 2.2 AA, including 2.5.7 Dragging Movements); REQ-SCR-007; Q-770; section 14 "Mapping studio behaviour"; section 17 property and end-to-end layers; spec owner's decision of 2026-12-31 (drag and drop in the visual mapper)

## Goal
Beside the canvas, a palette lists every function node kind the graph library supports
(`FunctionSpec` in `packages/mapping-graph/src/nodes.ts`): `ctx.fmt.date`, `ctx.fmt.decimal` and
`ctx.fmt.pad`; `ctx.codes.lookup`, `reverse` and `require`; `ctx.counters.next`; and `ctx.state.get`.
A Developer drags a function onto an edge or an output field, fills in its few settings (format,
places, code list, counter key, state namespace) in a small form, and the function is inserted into
that mapping line as compiling code: the value that fed the field becomes the function's input,
inside the same write. Nothing is inserted until the form is confirmed. Today functions are added only
through the step form as a new variable; that stays.

## Inputs
- `packages/mapping-graph/src/nodes.ts` (`FunctionSpec`, `ValueSpec`, `buildValue`, the private
  `value` and `service` builders, `trackingName`), `edit.ts` (`withBody`, `writeOf`, `exprUses`,
  `scopeAt`), `order.ts` (`orderUses`, `orderLabel`).
- `apps/web/src/lib/mappings/canvas-forms.ts` (`STEP_CHOICES` "Function" group, `formFields`,
  `stepEdit`, `DATE_FORMATS`, the code-list picker), `canvas.ts` (edges as "feeds", `sources`),
  `canvas-step-form.tsx`, `mapping-canvas.tsx`.
- WP-922's confirm dialog (for a function with no input dropped on a mapped field).

## Deliverables
1. `wrapValue(graph, { at, field, source?, fn })` in `packages/mapping-graph`: in the write of step
   `at`, the value of output field `field` (or, with `source`, the one input of that value an edge
   stands for) becomes the input of function `fn` (a `FunctionSpec` without its input), keeping the
   wrapped expression's source text. The input converts as the step form's `buildValue` does for that
   function (for example a decimal read for `fmt.decimal`), or the edit is refused with the reason
   when the value cannot be the function's input. Also available for a variable's binding, so a
   function dropped on an edge into a variable node wraps that variable's value.
2. Functions without an input (`ctx.counters.next`) are dropped on an output field only: on an unmapped
   field they become its value; on a mapped field they go through WP-922's replace-or-combine dialog.
   Dropped on an edge they are refused with the reason.
3. The palette: one entry per function kind with its label from `STEP_CHOICES`, grouped (Format, Code
   lists, Counters and state), draggable onto edges (a drop zone at each edge's midpoint that is shown
   while a function is dragged) and onto output field nodes; invalid targets are dimmed and say why.
4. Form after a drop: the function's settings (`formFields`), the input it will wrap, and the printed
   line; Insert and Cancel. Order-bound functions (`counters.next`, `state.get`, REQ-SCR-007, Q-770)
   show the step number they will run in, as WP-834 deliverable 3 does.
5. Single-pointer and keyboard alternative (WCAG 2.5.7, REQ-WEB-007): a palette entry has an
   "Insert…" button that starts place mode. In place mode a click or tap on an output field node, or
   Enter on a focused one, chooses the target; the form then offers which input to wrap (the whole
   value, or one of its inputs: what an edge drop chooses directly). Escape leaves place mode. The
   palette is a list of buttons in the tab order, and place mode is announced.
6. Announcements: the status line says when a function is picked up, which target it is over, the
   result ("Inserted Format a date into step 4: header · orderDate") and refusals with reasons.
7. Viewers (REQ-WEB-004): the palette is not shown.
8. `docs/guide/mappings/visual.md`: a "Function palette" section: each function, where it can be
   dropped, what it prints, and the place-mode alternative.

## Acceptance criteria
- [ ] AC1 Every function kind of `FunctionSpec` is in the palette and can be inserted into a mapping
  line of the section 10 example, by edge drop where it takes an input and by output field drop; each
  printed line compiles and the draft's test cases run on save (one test per kind; REQ-WEB-023).
- [ ] AC2 An edge drop wraps exactly the input the edge stands for, an output field drop wraps the
  whole value, and the wrapped expression's text is unchanged inside the call (unit tests).
- [ ] AC3 Only the target write's step changes: every other step prints byte-identical, and the
  printed order of order-bound calls is the original order with the inserted call at the target step
  (unit tests with `orderUses`; REQ-SCR-007).
- [ ] AC4 `ctx.counters.next` on an edge is refused with the reason; on a mapped output field it opens
  WP-922's dialog; on an unmapped one it becomes the value (unit and component tests).
- [ ] AC5 Property (fast-check, in the WP-830 generate-and-compare job): for generated scripts and
  random palette drops of every function kind onto every offered edge and output field, the printed
  script compiles, parse(print(g)) equals g, every step other than the target is byte-identical and
  the steps keep their order. 1,000 cases in CI, wired for 100,000 nightly.
- [ ] AC6 Single-pointer and keyboard: each kind can be inserted with "Insert…" and clicks or taps
  only, and with the keyboard only; picking up, targets, results and refusals are announced
  (component tests; REQ-WEB-007, WCAG 2.5.7).
- [ ] AC7 Playwright journeys: drag "Format a date" onto the edge into the section 10 order date
  field, set the format, save and see the test cases run; drag "Look up a code" onto an output field
  and pick a code list; insert a counter with place mode by keyboard only; a Viewer sees no palette.
  axe reports no serious or critical issue with the palette, place mode and the form open, in light
  and dark themes.

## Test plan
Unit tests for `wrapValue` per function kind and per refusal; the palette property; component tests
of the palette, edge drop zones, place mode and the form; Playwright journeys and axe.

## Out of scope
New function kinds, actions or guards in the palette (actions and guards stay in the step form);
nesting a function inside another function's settings; editing an existing function node's settings
(the step form and the Code tab do that today).

## Frozen contracts
None. `packages/mapping-sdk/index.d.ts` is unchanged: the palette uses only functions the SDK has.

## New dependencies
None.

## Size
About 1,800 to 2,300 changed lines. If it grows past about 2,500, split the place mode and keyboard
work into WP-923b.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
