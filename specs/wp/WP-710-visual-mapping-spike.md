# WP-710: Spike: visual mapping on top of mapping scripts
Phase: P7 · Packages: docs/spikes (new `visual-mapping.md`), tools/visual-mapping-spike (new, private, not published or deployed) · Depends on: WP-511, WP-528, WP-527, WP-206
Requirements: section 18 ("a spike on visual mapping"); section 2 non-goals; section 10 (mapping scripts, SDK contract); section 14 (mapping studio); REQ-GRM-013, REQ-GRM-018; ADR-009; Q-747
Start condition: Q-747 is answered. A builder that finds this unmet reports BLOCKED and stops; the factory's status script reads only WP ids, so it may list this package as ready.

## Goal
A written report answers the questions of the decided Q-747: whether a visual mapping can be stored
as, and regenerated from, a TypeScript mapping script that today's compiler, sandbox and test cases
accept unchanged; which section 10 constructs a visual editor can show and which stay code-only; how
grammar structure and documentation feed the editor; and what a v1.2 feature would cost. A throwaway
prototype in `tools/visual-mapping-spike` demonstrates the round trip on three section 10 example
fixtures. No product package changes.

## Inputs
- The decided Q-747; section 10 and the WP-527 example fixtures; the mapping studio (WP-511, WP-528); grammar typegen (WP-206); React Flow (ADR-009).

## Deliverables
1. `docs/spikes/visual-mapping.md`: findings, a construct coverage table, a recommendation and an estimate.
2. `tools/visual-mapping-spike`: a script-to-graph and graph-to-script converter and a minimal React Flow page served by Vite or Next in dev only; `private: true`.

## Acceptance criteria
- [ ] AC1 The prototype converts three WP-527 fixtures to a graph and back to TypeScript that compiles with the existing compiler and passes the fixtures' test cases unchanged (Q-747 point 1).
- [ ] AC2 The report's coverage table lists every SDK construct of section 10 as representable, partly representable or code-only, with a reason.
- [ ] AC3 The report gives an estimate in work packages for a v1.2 visual mapper and names any frozen contract it would change.
- [ ] AC4 No file under `apps/`, `packages/` or any frozen contract changes; the prototype has no new runtime dependency outside `tools/visual-mapping-spike`, and those pass the license gate.

## Test plan
Unit tests for the converters on the three fixtures.

## Out of scope
Any console or API change. Choosing to build a visual mapper (the spec owner decides from the report).

## Size
About 600 to 1,000 changed lines, report included.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
