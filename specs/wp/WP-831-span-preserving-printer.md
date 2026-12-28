# WP-831: Visual mapper 2: span-preserving printer
Phase: P8 · Packages: packages/mapping-graph · Depends on: WP-830
Requirements: REQ-WEB-015; section 14 "Mapping studio behaviour"; docs/spikes/visual-mapping.md; P8 backlog entry 7 (findings 3 and 4)

## Goal
Printing a graph after an edit changes only the steps the user changed: untouched steps are copied from
the original source text with their comments and formatting, so a visual save of a hand-written script
shows a diff only where the user edited. Comments inside expressions and after a block's last statement
survive.

## Inputs
WP-830's graph with spans; spike findings 3 (formatting changes on first save) and 4 (comment loss).

## Deliverables
1. `printMapping(graph, { original })`: reuse spans for unchanged steps; print changed and new steps in
   the library style, indented to their block.
2. Comment attachment: leading, trailing, inner-expression and end-of-block comments kept with their
   step; multi-line block comments keep inner indentation.
3. Literal preservation: untouched string and number literals keep their source spelling (`0x10` stays).

## Acceptance criteria
- [ ] AC1 Parsing and printing an unedited script with `original` returns the exact input bytes for
  every WP-207 sample and every property-generated script (REQ-WEB-015).
- [ ] AC2 Editing one step changes only that step's lines in a line diff (property: random single-step
  edits).
- [ ] AC3 Comments in the four positions of finding 4 survive an edit of a neighbouring step.
- [ ] AC4 The WP-830 generate-and-compare property still holds with span reuse.

## Test plan
Unit and property tests in the package.

## Out of scope
UI.

## Frozen contracts
None.

## Size
About 800 to 1,100 changed lines.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
