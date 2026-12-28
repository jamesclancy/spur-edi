# WP-833: Visual mapper 4: canvas, part 1 (reads, targets, variables, loops, drag a field onto a field)
Phase: P8 · Packages: apps/web (visual canvas, layout, edit operations), packages/mapping-graph (edit operations on the graph) · Depends on: WP-830, WP-832
Requirements: REQ-WEB-015; section 14 "Mapping studio behaviour"; docs/spikes/visual-mapping.md; P8 backlog entry 7; ADR-009 (React Flow, `@xyflow/react`)

## Goal
A React Flow canvas shows a mapping's graph: read nodes, target nodes, variable nodes and loop nodes,
laid out by kind as the spike does, with each step's order visible. Dragging an input field onto an output
field adds a mapping line (a write step) in the right place in the order; deleting and reordering steps
work. Edits change the graph through library operations, never by editing text.

## Inputs
WP-830's graph and `src/flow.ts` of the spike as the starting layout; WP-832's panes; spike finding 5
(order matters).

## Deliverables
1. Graph edit operations in `packages/mapping-graph`: add write, add variable, add loop, remove step,
   move step, each returning a new graph.
2. Canvas nodes and edges for the four kinds, with step numbers.
3. Drag from an input handle to an output handle inside or outside a loop scope.
4. Computed layout; no stored positions.

## Acceptance criteria
- [ ] AC1 For the section 10 example, the canvas shows every read, target, variable and loop node of the
  spike's graph, numbered in step order.
- [ ] AC2 Dragging `BGM · 1004` onto an output field adds one write step whose printed line compiles,
  and the draft's test cases still pass.
- [ ] AC3 Dragging inside a loop scope writes relative to the loop item.
- [ ] AC4 Moving a step changes the printed order, and the canvas never offers to move a step past one
  it depends on (a variable before its use).
- [ ] AC5 Each edit operation is property-tested: the printed script compiles and parse(print(g)) equals
  g.

## Test plan
Library property tests; component tests of the canvas with React Flow's test utilities.

## Out of scope
Function nodes, guards and code nodes (WP-834); tabs and save (WP-835).

## Frozen contracts
None.

## Size
About 1,100 to 1,400 changed lines.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
