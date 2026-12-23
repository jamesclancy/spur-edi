# WP-303b: Inbound control numbers and passthrough routes
Phase: P3 · Packages: packages/engine (parse, envelope hand-off) · Depends on: WP-303, WP-306
Requirements: REQ-ENV-004, REQ-ENG-020..027, REQ-ENG-040..047; section 8 stage 2 ("Passthrough routes skip translation"); section 7 control number item; Q-173

## Goal
The parse stage records every inbound interchange, group and message control number as a control-number item with a conditional put (REQ-ENV-004). A repeat follows the sending partner's `duplicateControlNumberPolicy`: `warn` adds a warning event and continues, `error` puts the file or document in `error` with `DUPLICATE_CONTROL_NUMBER`. Routes with `mode: passthrough` skip translation: parsed documents go straight to the envelope step (WP-306), which picks the outbound leg and writes them with their own grammar.

## Inputs
- Section 12 REQ-ENV-004; section 7 control number item (`T#<t>#CN#<partnerId>#<standard>#<level>#<direction>`); `TrackingStore.recordControlNumber` (`FirstWrite`) and `getControlNumber`.
- `@spur/domain` partner attributes `duplicateControlNumberPolicy` (`warn` | `error`).
- WP-303 parse step and process job skeleton; WP-306 envelope step (accepts a document and its tree).
- Q-173 (passthrough routes and envelope numbering).

## Deliverables
- Control-number recording in the parse step: interchange (UNB 0020, ISA13), group (UNG 0048, GS06) and message (UNH 0062, ST02) levels, direction `in`, keyed by the resolved sending partner; skipped when the partner is unset.
- Duplicate policy handling with events; a re-run of the same job is not a duplicate of itself (the stored `artifactId` equals the caller's).
- Passthrough: when the route's mode is `passthrough`, parsed documents are handed to the envelope step without a translation rule or mapping, keeping editype and message type.

## Acceptance criteria
- [ ] AC1 The first interchange with ISA13 `000000001` from a partner records one item per level; the same numbers again under policy `warn` add a warning event and process; under `error` the file is `error` with `DUPLICATE_CONTROL_NUMBER` (REQ-ENV-004).
- [ ] AC2 Re-running the same parse job after a crash does not report its own control numbers as duplicates (REQ-ENG-004, REQ-ENV-004).
- [ ] AC3 The same control number from two different partners is not a duplicate (REQ-ENV-004).
- [ ] AC4 A passthrough route takes an EDIFACT file through parse and envelope with no translation rule configured, and no `NO_TRANSLATION` error is raised (section 8 stage 2).

## Test plan
- Unit tests in `packages/engine/test/parse/` with the memory adapter set and fixtures from `packages/test-fixtures`.

## Out of scope
- Outbound control numbers (WP-306). Acknowledgements (WP-308).

## Size
About 600 lines with tests.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
