# WP-324: A restarted document keeps its grammar, and a tenant grammar wins over a shared one of the same version
Phase: P3 · Packages: packages/engine (`src/parse/restart.ts`, `src/parse/config.ts`, the step that stores a translated or passthrough document's output tree, their tests) · Depends on: WP-303b, WP-305, WP-306b
Requirements: REQ-ENG-005, REQ-ENG-020..027, REQ-ENG-030..038, REQ-GRM-002, REQ-CON-004; section 8 "Run modes" (retry and reprocess), stage 2 "Passthrough routes skip translation"; Q-540 (decided 2026-12-25), Q-279, Q-282 point 5; follow-ups of PR #291

## Goal
A document retried from its failed stage is written with the grammar it was checked against, as the flush now does for merged documents (PR #291, Q-540). Today `outputSource` in `parse/restart.ts` looks up a non-acknowledgement document's grammar again by its message type (`GrammarLookup.get(editype, messageType)`). When that type does not name a grammar (a passthrough or translated document whose grammar was found through the envelope, such as `ORDERS_D96A` for UNH type `ORDERS`, or an X12 grammar found by its transaction set id), the retry fails with `CONFIG_INVALID`, the same class of bug as the merged-acknowledgement flush. Separately, `GrammarLookup.at` resolves a tenant grammar whose name and version equal a shared pack grammar's to the shared one, so parse, translate and flush can use the wrong grammar. After this package both are fixed, each by a test that fails first.

## Inputs
- `packages/engine/src/parse/restart.ts`: `outputSource` (the `else` branch: `grammars.get(editype, messageType)`), `storedTree`, `inboundSource`.
- `packages/engine/src/parse/config.ts`: `GrammarLookup` (`#tenantDocs`, `#docs` = tenant then shared, `find`, `at`, `get`, `forEnvelope`).
- `packages/grammar/src/resolve.ts` `grammarSource`: with a version given, the last matching document wins, so the shared copy, listed after the tenant's, is returned.
- PR #291 and `packages/engine/src/flush/stage.ts` `memberGrammar` (`// SPEC-Q-540`): a merged member record carries `grammar: { messageType, version }`; the flush loads it with `GrammarLookup.at`, falls back to the newest of the same name, then to the message type for records written before the change.

## Deliverables
1. **Failing tests first** for: a passthrough EDIFACT document whose grammar is `ORDERS_D96A`, retried after an envelope failure; a translated X12 document whose grammar is found by transaction set id, retried after an envelope or deliver-side failure; a tenant grammar `X/1` beside a shared pack `X/1`, parsed, translated and flushed.
2. **Grammar with the stored tree.** Where the engine stores a document's output tree for a later stage (translate outputs and passthrough documents), it also stores the grammar's name and version, in the same way #291 stores them on merged member records. The artifact item and the frozen ports do not change: the reference lives in the stored record (SPEC-Q-540 reading applied to restart).
3. **Restart.** `outputSource` loads that grammar with `GrammarLookup.at`; if the snapshot no longer holds the version, the newest grammar of the same name; for records written before this change, the current lookup by message type, then `forEnvelope` for EDIFACT and X12. The serialize check that follows stays, so a document that no longer fits fails with `SERIALIZE_INVALID` (Q-282 point 5).
4. **Tenant first.** `GrammarLookup.at` (and the base-layer source `loadGrammar` uses through it) looks in the tenant's grammars before the shared packs, so `find` and `at` agree that a tenant grammar shadows a shared one of the same name, at every version.
5. **Comments.** `// SPEC-Q-540` on the restart path; the `GrammarLookup` doc comment states the tenant-first rule for a named version.

## Acceptance criteria
Each case is a test written first: it fails on main and passes after the change.
- [ ] AC1 A passthrough EDIFACT document parsed with grammar `ORDERS_D96A` (UNH type `ORDERS`), whose envelope step failed, is retried and delivered; on main it ends `error` `CONFIG_INVALID` (REQ-ENG-020..027, section 8 "Run modes").
- [ ] AC2 A translated X12 document whose output grammar is found by transaction set id, retried from `translated`, is written with that grammar (REQ-ENG-030..038).
- [ ] AC3 After the tenant publishes version 2 of the document's grammar, the retry still writes with version 1, the version the document was checked with; with version 1 removed from the snapshot it uses version 2 (Q-540 decision, REQ-ENG-005).
- [ ] AC4 A document stored before this change (no grammar on its record) is retried exactly as today: the existing restart tests pass unchanged.
- [ ] AC5 With tenant grammar `X/1` and shared pack grammar `X/1` that differ in one field, parse, translate and flush each use the tenant's; `GrammarLookup.at('...', 'X', 1)` returns the tenant's (REQ-GRM-002).
- [ ] AC6 A tenant grammar that extends a shared base of another name still resolves its base from the packs (existing layered-grammar tests pass).
- [ ] AC7 A re-run of the retry after a crash writes the same bytes (REQ-ENG-005).

## Test plan
- Unit tests in `packages/engine/test/parse/` for `GrammarLookup` (AC5, AC6) and the restart path (AC1 to AC4, AC7), with fixture grammars only.
- Test names carry the ids, for example `Q-540 REQ-ENG-020 a retried passthrough document keeps its grammar`.

## Out of scope
- Any change to `packages/ports/src`, `packages/tracking/src/keys.ts` or `packages/grammar/schema`. If the reference cannot live in the stored record, write a CR and stop.
- Refusing a tenant grammar with the same name and version as a shared pack at publish time (API side).
- The flush's range allocation (WP-306f).

## Size
About 500 to 800 changed lines with tests.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
