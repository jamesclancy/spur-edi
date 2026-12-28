# WP-832: Visual mapper 3: grammar trees as handles
Phase: P8 · Packages: apps/web (visual mapper input and output tree panes, filter editor) · Depends on: WP-830, WP-511, WP-206, WP-528
Requirements: REQ-WEB-015; section 14 "Mapping studio behaviour"; docs/spikes/visual-mapping.md; P8 backlog entry 7; REQ-GRM-013, REQ-GRM-015 to REQ-GRM-018; section 14 grammar hints and test bench warnings

## Goal
The visual view shows the input and output grammar trees as panes whose fields are drag handles, built
from `listCompletions` with the same documentation the code view shows (title, usage, description,
code meanings), required output fields marked, and a small editor for qualifier filters such as
`NAD[3035=BY]` that offers code meanings from `fieldDocs`.

## Inputs
`packages/grammar/src/typegen/docs.ts` (`listCompletions`, `pathDocs`, `fieldDocs`); the mapping
studio's grammar loading (WP-511, WP-528); spike section 3.

## Deliverables
1. Tree panes with lazy expansion, search, docs on hover and focus, required markers.
2. Filter editor producing path filters the parser of WP-830 reads back.
3. Unknown-path flagging for read and target nodes whose path the grammar does not know.

## Acceptance criteria
- [ ] AC1 For the section 10 example, every read and target path resolves in the panes with the same
  title and usage the Monaco hover shows (spike section 3, REQ-GRM-018).
- [ ] AC2 Output fields with `usage: required` are marked; the marker clears when a target node writes
  them.
- [ ] AC3 A filter built in the editor prints as `SEG[field=value]` and parses back to the same filter.
- [ ] AC4 Panes are keyboard navigable (arrow keys, expand, collapse) and pass axe with no serious issue
  (REQ-WEB-007).

## Test plan
Component tests with the sample grammars.

## Out of scope
The canvas (WP-833).

## Frozen contracts
None.

## Size
About 800 to 1,100 changed lines.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
