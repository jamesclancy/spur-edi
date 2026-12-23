# WP-303b: Inbound control numbers and passthrough routes
Phase: P3 · Packages: packages/engine (parse, envelope hand-off, deliver name), packages/channels (the skip rule of the outbound adapters) · Depends on: WP-303, WP-306, WP-307
Requirements: REQ-CH-001, REQ-ENG-006, REQ-ENV-004, REQ-ENG-020..027, REQ-ENG-040..047; section 8 stage 2 ("Passthrough routes skip translation"); section 7 control number item; Q-173

## Goal
The parse stage records every inbound interchange, group and message control number as a control-number item with a conditional put (REQ-ENV-004). A repeat follows the sending partner's `duplicateControlNumberPolicy`: `warn` adds a warning event and continues, `error` puts the file or document in `error` with `DUPLICATE_CONTROL_NUMBER`. Routes with `mode: passthrough` skip translation: parsed documents go straight to the envelope step (WP-306), which picks the outbound leg and writes them with their own grammar.

## Inputs
- Section 12 REQ-ENV-004; section 7 control number item (`T#<t>#CN#<partnerId>#<standard>#<level>#<direction>`); `TrackingStore.recordControlNumber` (`FirstWrite`) and `getControlNumber`.
- `@spur/domain` partner attributes `duplicateControlNumberPolicy` (`warn` | `error`).
- WP-303 parse step and process job skeleton; WP-306 envelope step (accepts a document and its tree).
- Q-173 (passthrough routes and envelope numbering).
- Q-267 (decided by the spec owner, 2026-12-23): without a template, a passthrough file keeps its original name and every other file is named by its artifact id. Dates in names come from the artifact's creation time.

## Deliverables
- Control-number recording in the parse step: interchange (UNB 0020, ISA13), group (UNG 0048, GS06) and message (UNH 0062, ST02) levels, direction `in`, keyed by the resolved sending partner; skipped when the partner is unset.
- Duplicate policy handling with events; a re-run of the same job is not a duplicate of itself (the stored `artifactId` equals the caller's).
- Passthrough: when the route's mode is `passthrough`, parsed documents are handed to the envelope step without a translation rule or mapping, keeping editype and message type.
- Names without a template (Q-267): when a passthrough route turns one inbound file into exactly one outbound file, the outbound artifact gets the inbound `filename`, and deliver uses it. If the file becomes several outbound files, each is named by its artifact id, so they cannot replace each other. The name passes the same safety checks as a rendered one.
- The skip rule (REQ-ENG-006): the outbound adapters that skip on the same name and size (`s3`, `sftp`, `ftp`, `localdir`) do so only when the engine says an earlier attempt of the same artifact may have sent the file. Otherwise a new `orders.csv` of the same size as yesterday's would be recorded as sent without being sent.
- `specs/questions/Q-267.md` set to answered with the decision; its markers become plain comments.

## Acceptance criteria
- [ ] AC1 The first interchange with ISA13 `000000001` from a partner records one item per level; the same numbers again under policy `warn` add a warning event and process; under `error` the file is `error` with `DUPLICATE_CONTROL_NUMBER` (REQ-ENV-004).
- [ ] AC2 Re-running the same parse job after a crash does not report its own control numbers as duplicates (REQ-ENG-004, REQ-ENV-004).
- [ ] AC3 The same control number from two different partners is not a duplicate (REQ-ENV-004).
- [ ] AC4 A passthrough route takes an EDIFACT file through parse and envelope with no translation rule configured, and no `NO_TRANSLATION` error is raised (section 8 stage 2).
- [ ] AC5 Without a template, `orders_1223.csv` on a passthrough route is delivered as `orders_1223.csv`; a passthrough file that becomes two outbound files, and a translated file, are named by artifact id; a template always wins (REQ-CH-001, Q-267).
- [ ] AC6 Two inbound files with the same name and size and different content are both sent, on each adapter that skips. A redelivery after a crash between the upload and the flip still skips (REQ-ENG-006).
- [ ] AC7 An original name with a path separator or a control character cannot leave the channel's folder (REQ-CH-001).

## Test plan
- Unit tests in `packages/engine/test/parse/` with the memory adapter set and fixtures from `packages/test-fixtures`.

## Out of scope
- Outbound control numbers (WP-306). Acknowledgements (WP-308).

## Size
About 800 lines with tests.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
