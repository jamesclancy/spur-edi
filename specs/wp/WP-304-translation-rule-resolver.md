# WP-304: Translation rule resolver and save-time ambiguity check
Phase: P3 · Packages: packages/engine (rules) · Depends on: WP-301, WP-005, WP-012
Requirements: REQ-PRT-010, REQ-PRT-011, REQ-SCR-010; section 12 "Translation rule resolution"; Q-027

## Goal
One pure function picks the translation rule for a document, and one pure function finds rule sets that could tie, so the outcome never depends on row order. `resolveTranslation` takes the snapshot's rules and partner groups plus the document's editype, message type, `alt`, sender and receiver, and scores every candidate with the section 12 table (sender 8, receiver 4, sender group 2, receiver group 1). Highest score wins, then highest `priority`. No candidate gives `NO_TRANSLATION`. The result lists every scored candidate so the `resolveTranslation` query (REQ-PRT-011, WP-502) can show why a rule fires. `findAmbiguousRules` takes a proposed rule set and reports every pair that can tie for some sender and receiver after score and priority, so a save is rejected with `AMBIGUOUS_TRANSLATION` (WP-502 calls it; it waits on this package). The translate stage (WP-305) calls `resolveTranslation`.

## Inputs
- Section 12 "Translation rule resolution" and REQ-PRT-011; section 7 `translation_rule`; `CompiledTranslationRule` and `CompiledPartnerGroup` in `@spur/ports` (rules carry the resolved `mappingVersionId`, REQ-SCR-010).
- Q-027: rules that pin a draft or resolve to no published version are rejected on write by WP-502, and the compiler fails as a backstop; the resolver never sees them.
- WP-502 AC8 (the query's expected shape: winning rule, its score, all scored candidates, `NO_TRANSLATION`).

## Deliverables
- `resolveTranslation(input, config)` returning `{ rule, score, candidates: [{ rule, score, matched: { fromPartner, toPartner, fromGroup, toGroup } }] }` or a `NO_TRANSLATION` result; never throws for a normal miss.
- `findAmbiguousRules(rules, groups)` returning the tying pairs with an example sender and receiver that makes them tie; empty when the set is safe. It considers partner-group membership: two rules on groups that share a partner can tie.
- Both exported from `@spur/engine` with Zod-validated inputs at the package boundary.

## Acceptance criteria
- [ ] AC1 Table-driven tests cover each scoring row alone and in combination (8, 4, 2, 1 and sums), and the highest score wins (REQ-PRT-010).
- [ ] AC2 With equal scores, the higher `priority` wins (REQ-PRT-010).
- [ ] AC3 Candidates must match editype, message type and `alt` (default empty); a rule with a partner filter that does not match is not a candidate (REQ-PRT-010).
- [ ] AC4 No candidate returns `NO_TRANSLATION` with an empty candidate list (REQ-PRT-010).
- [ ] AC5 Two rules with equal score and priority for some sender and receiver are reported by `findAmbiguousRules` with that example, including the group case where a partner belongs to both groups; a set with distinct priorities is not (section 18 minimum "ties rejected on save").
- [ ] AC6 Shuffling the rule order never changes the result (section 12 "never depends on row order"; a property test with fast-check).
- [ ] AC7 The result names the rule's `mappingVersionId` (REQ-SCR-010).

## Test plan
- Unit and property tests in `packages/engine/test/rules/`.

## Out of scope
- The GraphQL query and the save path (WP-502). Running the mapping (WP-305).

## Size
About 600 lines with tests.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
