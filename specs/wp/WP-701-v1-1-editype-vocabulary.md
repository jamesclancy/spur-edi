# WP-701: The v1.1 editype vocabulary in the contracts, domain, engine and console
Phase: P7 · Packages: packages/grammar (schema, CHECKSUM, generated validator, typegen), packages/domain (`vocab.ts`), packages/mapping-sdk (`index.d.ts`, API report), packages/ports (`tracking.ts` `ControlNumberKey.standard`), packages/graphql (`Editype` enum mapping, emitted SDL), apps/api (`schema.graphql`), packages/engine (`sniff.ts`, editype switches), packages/edi-core (`CodecRegistry` message), apps/web (editype lists) · Depends on: CR-043 (approved), Q-740 to Q-744 (answered), WP-006, WP-007, WP-008, WP-102, WP-206, WP-303
Requirements: section 2 capability catalogue (v1.1 editypes); REQ-GRM-001, REQ-GRM-013; section 8 stage 2 (sniffing); section 13 `Editype`; CR-043; Q-014 point 3
Start condition: CR-043 has `Status: approved`, and Q-740 to Q-744 are answered. A builder that finds this unmet reports BLOCKED and stops; the factory's status script reads only WP ids, so it may list this package as ready.

## Goal
The frozen contracts and the shared vocabulary know the four v1.1 editypes, exactly as CR-043 is
approved: the grammar schema accepts `idoc`, `tradacoms`, `xlsx` and `template` grammars with the new
syntax properties, `Editype` has the new values in GraphQL, the SDK and the domain, and every place that
switches over editypes handles them. Until a codec is registered, a route, rule or parse that uses one
of them is refused with `CONFIG_INVALID` ("no codec for editype ..."), so the codecs (WP-702 to WP-706)
can land in any order. Sniffing recognises TRADACOMS, IDoc and xlsx inputs as CR-043 point 5 says.
This package starts only after CR-043 is approved; its PR is the only one that edits the frozen files.

## Inputs
- CR-043 as approved (its Decision section), and the decided Q-740 to Q-744 for the syntax properties kept.
- `packages/grammar/schema/grammar.v1.json`, `scripts/generate-validator.ts`; `packages/domain/src/vocab.ts`; `packages/mapping-sdk/index.d.ts`; `packages/ports/src/tracking.ts`; `apps/api/schema.graphql` and the Pothos `Editype` enum in `packages/graphql/src/schema/common.ts`.
- `packages/engine/src/sniff.ts`; the editype lists in `apps/web` (`routing-forms.ts`, translations screen, new mapping, grammar list).

## Deliverables
1. Schema changes of CR-043 section 1, regenerated validator and new `CHECKSUM`; grammar types in `packages/grammar/src/types.ts`.
2. `EDITYPES` with the four values; SDK `Editype` and API report; `ControlNumberKey.standard` with `tradacoms`; GraphQL enum and emitted SDL.
3. Sniffing per CR-043 point 5 (never `template`).
4. Every exhaustive switch over editypes handles the new values; `CodecRegistry.get` keeps its `CONFIG_INVALID` for an unregistered editype, and saving a route leg, translation rule or grammar draft with a new editype is allowed (the codec is checked at parse and publish time).
5. Console: the new editypes appear in editype pickers and lists with their labels (IDoc, TRADACOMS, Excel, Template); `template` is not offered for inbound legs.
6. One sample grammar per new editype under `packages/grammar-packs/samples` that validates against the schema (invented message types only, Q-740).

## Acceptance criteria
- [ ] AC1 Each new sample grammar validates against `grammar.v1.json`; 4 invalid fixtures per new property (`sheet` too long, `template` missing for `editype: template`, `envelope` on xlsx, `separators.tag` of two characters) are rejected with their paths (REQ-GRM-001, CR-043).
- [ ] AC2 Every grammar valid before the change still validates (the existing schema fixtures and golden grammars pass unchanged).
- [ ] AC3 GraphQL `Editype` round-trips the four values between the API and `@spur/domain` (upper-case in GraphQL, lower-case in the domain); the emitted SDL matches `apps/api/schema.graphql`.
- [ ] AC4 A type-check test: a mapping declaring `to: { editype: 'xlsx', messageType: ... }` compiles; `'excel'` does not (CR-043 point 3).
- [ ] AC5 Sniffing: inputs starting with `STX=`, with `EDI_DC40`, and with the zip signature are sniffed as `tradacoms`, `idoc` and `xlsx`; no input is sniffed as `template`; the existing sniff cases are unchanged (section 8 stage 2).
- [ ] AC6 Parsing a file on a leg whose editype has no registered codec ends the file `error` with `CONFIG_INVALID` naming the editype, and nothing else is written.
- [ ] AC7 Console: the route form offers the four editypes for outbound legs and all but `template` for inbound legs (unit test of `routing-forms.ts`).
- [ ] AC8 Generated grammar types (REQ-GRM-013) are produced for each new sample grammar.

## Test plan
Schema fixture tests in `packages/grammar`; type tests in `packages/mapping-sdk`; GraphQL schema test; engine sniff and parse unit tests; `apps/web` unit tests.

## Out of scope
Any codec (WP-702 to WP-706). Envelope profile settings for TRADACOMS or IDoc (WP-703, WP-704). Changing anything CR-043 does not name.

## Size
About 600 to 900 changed lines, not counting the emitted SDL, the API report and the generated validator.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
