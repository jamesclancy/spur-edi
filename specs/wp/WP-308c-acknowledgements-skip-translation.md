# WP-308c: Inbound acknowledgements skip translation
Phase: P3 · Packages: packages/engine (acks, translate, parse restart), specs/sections/08-processing-pipeline.md, specs/sections/12-partners-envelopes-acknowledgements-code-lists-c.md · Depends on: WP-308b, WP-305
Requirements: REQ-ACK-003, REQ-ENG-030..038 (translate stage), REQ-ENG-060..064; section 8 stage 3 and stage 6; Q-285 point 3 (decided 2026-12-24)

## Goal
After WP-308b, an inbound 997, 999 or CONTRL is matched to our sent file, or kept as unmatched with an `ACK_UNMATCHED` warning, and then still goes through translation. On a route with no translation rule for it, the acknowledgement document ends in `NO_TRANSLATION`, and its inbound run shows an error. Q-285 point 3 decided that such a document skips translation and ends `ok`, unless a translation rule resolves for it. With this package, an acknowledgement nobody maps no longer turns a run red. A tenant that does map 997s (for example to forward them as JSON) keeps that behaviour.

## Inputs
- Q-285 point 3: "an inbound 997, 999 or CONTRL, once matched or kept as unmatched, skips translation and ends `ok`, unless its route has a translation rule for it."
- `packages/engine/src/acks/match.ts`: `readAcknowledgement(tree, grammar)`, `AckMatchStep`, which runs before translate in `createProcessStage([ackMatch, translate, envelope])`.
- `packages/engine/src/translate/step.ts`: the passthrough skip (`route.mode === 'passthrough'` returns `() => ({})`), `findBundle` and the rule resolver (`packages/engine/src/rules/resolve.ts`: `NO_TRANSLATION`, `AMBIGUOUS_TRANSLATION`).
- `createDocumentStage('parsed', [translate, envelope])`: a document retried at stage `parsed` goes through translate without the match step.
- Translation rules are not scoped to a route (`CompiledTranslationRule` keys on editype, message type, `alt` and partners or groups). "Its route has a translation rule for it" is therefore read as "the section 12 resolver finds a rule for the document with the route's snapshot". This is the only reading the contract supports.

## Deliverables
- The translate step skips an acknowledgement document (as `readAcknowledgement` recognises it) when the resolver returns `NO_TRANSLATION` for it. The document ends `ok` with no outbound documents and no error, and gets one info event saying translation was skipped because no rule matches an acknowledgement (suggested code `ACK_NOT_TRANSLATED`).
- `AMBIGUOUS_TRANSLATION` and a rule that names a missing mapping version stay errors, as for any document. A rule that resolves runs the mapping as today.
- The same holds when the document is retried or reprocessed at stage `parsed` (document stage), where the match step does not run. Recognising the acknowledgement must not depend on the match step having run in the same job.
- Matching is unchanged: the outbound file's `ackState`, events and errors are set exactly as WP-308b does.
- Spec text: section 8 stage 3 gains "An inbound 997, 999 or CONTRL that no translation rule matches skips translation and ends `ok` (Q-285)". REQ-ACK-003 gains the same sentence.

## Acceptance criteria
- [ ] AC1 A 997 that matches a sent file, on a route with no rule for 997, ends `ok` with no `NO_TRANSLATION` error. Its run completes without an error count, and the sent file's `ackState` is set as in WP-308b (Q-285 point 3, REQ-ACK-003).
- [ ] AC2 An unmatched CONTRL (kept with `ACK_UNMATCHED`) with no rule ends `ok` the same way (Q-285 point 3).
- [ ] AC3 A 999 for which a translation rule resolves is translated by its mapping, and its outputs go on to envelope as today.
- [ ] AC4 An acknowledgement for which two rules match equally still ends `error` with `AMBIGUOUS_TRANSLATION`.
- [ ] AC5 A non-acknowledgement document with no rule still ends `error` with `NO_TRANSLATION` (REQ-ENG-030..038 unchanged).
- [ ] AC6 An acknowledgement document retried from stage `parsed` with no rule ends `ok` without translation.
- [ ] AC7 Sections 8 and 12 carry the Q-285 sentence.

## Test plan
- Unit tests in `packages/engine/test/acks/` and `packages/engine/test/translate/` with the memory adapter set, the X12 997 and 999 test grammars and the CONTRL pack grammar used by WP-308b's tests.
- Test names carry the ids, for example `Q-285 AC1 a matched 997 with no rule ends ok without translation`.

## Out of scope
- Matching rules, overdue sweep and generation (WP-308, WP-308a, WP-308b).
- Any frozen contract change. The match step reads no new port.

## Size
About 400 changed lines with tests.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
