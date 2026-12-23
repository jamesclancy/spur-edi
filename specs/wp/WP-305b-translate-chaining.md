# WP-305b: Translate chaining up to depth 5
Phase: P3 · Packages: packages/engine (translate) · Depends on: WP-305
Requirements: REQ-ENG-030..038, REQ-SCR-003, REQ-SCR-010, REQ-PRT-010; section 8 stage 3 ("A mapping may chain an output into another translation, up to depth 5"); section 10 `ctx.chain`; Q-246

## Goal
A mapping can pass a document to `ctx.chain(doc, { alt })`, and the translate step runs it through another translation in the same pass: the chained document's editype, message type and `alt` select the next rule (WP-304), with the same partners, at `chainDepth + 1`. Outputs of the last translation become outbound documents as in WP-305. Depth is capped at 5 (`maxChainDepth`); a deeper chain fails with `MAPPING_LIMIT`. Chained documents count towards `maxOutputDocuments` (Q-246). Every translated output records the mapping version that produced it, and its lineage names the input document.

## Inputs
- WP-305 translate step; WP-304 `resolveTranslation` with `alt`; `ScriptResult.chained` (`ScriptChainedDocument` with `alt`); `ScriptInput.chainDepth`.
- Q-246 (one output budget for outputs, emitted and chained documents).

## Deliverables
- Chained translation inside the translate step, reusing the job's session; intermediate chained documents are not stored as artifacts unless they fail (the failing step's error names the chain position).
- Side effects of every step in a chain commit together with the input's commit, or not at all.
- Error details for a failure inside a chain name the mapping and version of the failing step (Q-139).

## Acceptance criteria
- [ ] AC1 A mapping that chains to a second mapping (selected by `alt`) produces the second mapping's outputs as outbound documents, each recording the second mapping's version id (REQ-SCR-010, section 8 stage 3).
- [ ] AC2 A chain of depth 5 succeeds; depth 6 fails with `MAPPING_LIMIT` and no outputs (section 18 minimum "chain depth limit", REQ-SCR-003).
- [ ] AC3 Chained plus emitted plus returned documents over `maxOutputDocuments` fail with `MAPPING_LIMIT` (Q-246).
- [ ] AC4 A chained document with no matching rule fails the input with `NO_TRANSLATION`, naming the chain step.
- [ ] AC5 A failure in step 2 of a chain commits none of step 1's side effects (REQ-SCR-006).

## Test plan
- Unit tests in `packages/engine/test/translate/` with small compiled chain mappings written for these tests.

## Out of scope
- Envelope and delivery of the outputs (WP-306).

## Size
About 600 lines with tests.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
