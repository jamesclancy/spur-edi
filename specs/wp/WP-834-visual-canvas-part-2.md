# WP-834: Visual mapper 5: canvas, part 2 (functions, guards, code nodes)
Phase: P8 · Packages: apps/web (function, guard and code nodes, forms), packages/mapping-graph (edit operations) · Depends on: WP-833
Requirements: REQ-WEB-015; section 14 "Mapping studio behaviour"; docs/spikes/visual-mapping.md; P8 backlog entry 7 (construct coverage table); REQ-SCR-007; Q-770

## Goal
The canvas adds function nodes for `ctx.fmt` (date, decimal, pad), `ctx.codes` (lookup, reverse,
require, with a code-list picker), `ctx.counters.next`, `ctx.state` (get, set, delete), `ctx.log`,
`ctx.setBusinessRef` and `ctx.emit`; guard nodes for `ctx.skip` and `ctx.fail`; and read-only code
nodes for everything else, which open the Code tab at their line.

## Inputs
The coverage table's "representable" and "partly representable" rows; WP-833's canvas and operations.

## Deliverables
1. Node types with small forms (format pickers, places, length and side, code-list picker from
   `codeLists`, counter key, state namespace and key, log template, guard condition and message).
2. Code nodes: grey, read-only, show the first lines of their source, with "Edit in code".
3. Order-bound actions (counters, state writes, `setBusinessRef`, `emit`) shown with their step number
   and never reordered silently.

## Acceptance criteria
- [ ] AC1 Every "representable" construct of the coverage table can be added from the canvas and prints
  a line that compiles (one test per construct).
- [ ] AC2 Partly representable constructs open as nodes in their common form and as code nodes otherwise,
  as the table says.
- [ ] AC3 A code node cannot be edited on the canvas; "Edit in code" opens the Code tab at its line (stub
  until WP-835 wires the tabs).
- [ ] AC4 Adding a counter call before an existing one shows both step numbers and the printed order
  matches the canvas (REQ-SCR-007).
- [ ] AC5 The four WP-207 samples open with the step and code-node counts the spike reports.

## Test plan
Library property tests for the new operations; component tests.

## Out of scope
Hooks and `@lib` bodies (stay code); tabs and save (WP-835).

## Frozen contracts
None.

## Size
About 1,100 to 1,400 changed lines.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
