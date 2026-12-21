# WP-114: X12 definition importer and template
Phase: P1 · Packages: packages/grammar, packages/edi-core (tests only), packages/test-fixtures · Depends on: WP-109
Requirements: REQ-GRM-012, REQ-GRM-001, REQ-GRM-015, REQ-CL-002; ADR-012 Consequences ("the grammar importer for customer-supplied X12 definitions and its CSV or JSON template are part of P1"); Q-030 point 1 (decided); section 1 clean-room rules

## Goal
A customer who holds their own X12 transaction-set definitions can describe one transaction set in a documented JSON template, and `importX12Definition` turns it into an X12 grammar that loads through `grammar.v1.json` and `parseGrammar`, with the Spur X12 envelope (ISA, GS, ST, SE, GE, IEA) around the customer's body segments, plus the code lists the template defines. The grammar then parses and serializes interchanges through the WP-109 codec. Spur ships no X12 transaction-set, segment, element or code-list content: the template, its documentation, examples and tests use only invented, clearly fictional segment ids and values (REQ-GRM-012, ADR-012, Q-007).

## Inputs
- REQ-GRM-012 and ADR-012: envelope grammars only; customer-supplied definitions through a documented CSV or JSON template. This work package picks the JSON form; a CSV form is out of scope (see below).
- Section 9: grammar document, structure nodes (`record`, `group`, `min`, `max`, first child identifies the group), field properties and types (`N` with implied decimals is the X12 `Nn` style), documentation properties (REQ-GRM-015).
- WP-006 `grammar.v1.json` (frozen), `validateGrammar`, `parseGrammar`, and the x12 sample `packages/grammar-packs/samples/x12/ZZ_DEMO_ORDER.sample.yaml`, whose envelope records are the reference for the envelope this importer emits.
- WP-109 X12 codec and envelope; WP-102 loader and structure automaton; WP-110 validator (for the round-trip test, through edi-core).
- Q-031 point 4 (decided): code list file format `{ code, name, columns: ["meaning"], entries: { "<code>": { "meaning": "..." } } }`, the `CompiledCodeList` shape minus the id.
- Q-034 (decided): `format` token language for `DT` and `TM`; `min`/`max` are lengths, `req` is presence, `repeat` is maximum repetitions.
- Q-035 (decided): `packages/grammar` never imports `packages/edi-core`.
- `X12_VERSIONS` in `packages/domain/src/config/envelope.ts`; `SpurError` codes in `packages/domain/src/errors.ts`.

## Deliverables
- `packages/grammar/src/import/x12/`: pure functions, no I/O (REQ-CON-002).
  - `x12TemplateSchema`: a Zod schema for template version 1. The template names the transaction set id (the `ST01` value), `messageType`, grammar `version`, X12 version (one of `X12_VERSIONS`), documentation properties, a body `structure` of segments and loops (`{ segment, min?, max? }` or `{ loop, min?, max?, children }`, the loop's first child identifying it), a `segments` map of segment id to documentation and an ordered element list (id, documentation, X12 data type `AN`, `ID`, `Nn` with n from 0 to 9, `R`, `DT`, `TM` or `B`, `req`, `min`, `max`, `format`, `codes`, `repeat`, or `composite` with sub-elements), and an optional `codeLists` map of list name to entries with a meaning per code.
  - `importX12Definition(input: unknown): { grammar: GrammarDocument; codeLists: GeneratedCodeList[] }`. It validates the input with `x12TemplateSchema`, then maps segments to records and loops to groups, `Nn` to `N` with `decimals: n`, the other types one to one, and documentation properties unchanged. It wraps the body in the envelope structure `ISA`, `GS` group, `ST` group with the body, `SE`, then `GE` and `IEA`, sets `envelope: { kind: x12, documentStart: ST, documentEnd: SE }`, and emits code lists in the Q-031 format. The output is canonical: the same template always gives the same grammar and code lists, with stable key and list order.
  - `envelope-records.ts`: Spur's own definitions of the ISA, GS, ST, SE, GE and IEA records, original work matching the sample grammar's envelope records.
  - Errors: an invalid template throws `SpurError` `GRAMMAR_INVALID`, listing every problem with its JSON path in the template. Problems include a body segment id that collides with an envelope id, an element type outside the list, a structure entry naming an undefined segment, a `codes` reference to an undefined list, and duplicate ids.
  - Exported from the package entry point. `zod` is added to `packages/grammar`'s dependencies from the workspace catalog (already approved under ADR-011).
- `packages/grammar/docs/x12-definition-template.md`: the template, documented field by field, with type mapping, loop rules, code lists, error messages, and a complete example using an invented transaction set. It states that customers supply their own definitions, that Spur ships none, and that nothing in the example comes from an ASC X12 guide.
- `packages/test-fixtures/x12-templates/`: at least three invented templates (minimal, loops nested two deep with composites and repeats, code lists with `Nn` decimals and `DT`/`TM` formats), plus invalid templates for the error cases. The expected grammar and code list JSON for each valid template is checked through the WP-101 golden harness.

## Acceptance criteria
- [ ] AC1 Each valid fixture template imports to a grammar that passes `validateGrammar` and `parseGrammar` (JSON), so it loads through `grammar.v1.json`. Every structure record exists in `records`, and the envelope is `{ kind: x12, documentStart: ST, documentEnd: SE }` (REQ-GRM-001, REQ-GRM-012, Q-018).
- [ ] AC2 Type mapping: `Nn` becomes `N` with `decimals: n`; `AN`, `ID`, `R`, `DT`, `TM` and `B` map one to one; `req`, `min`, `max`, `format`, `repeat`, `codes` and composite sub-elements carry over unchanged. One test per type and property (section 9 field types, Q-034).
- [ ] AC3 Loops become groups whose first child is the loop's first segment, with `min` and `max` defaulting to 0 and 1 as in section 9. A two-level nested loop gives the expected structure (section 9 structure nodes).
- [ ] AC4 Documentation properties (`title`, `description`, `usage`, `example`, `notes`) on the transaction set, loops, segments, elements and sub-elements appear on the matching grammar nodes. A description longer than 4,000 characters is a template error (REQ-GRM-015).
- [ ] AC5 Code lists in the template are emitted in the Q-031 format with a meaning per code, and fields with `codes` name an emitted or envelope list. A `codes` reference to an undefined list is a template error (REQ-CL-002).
- [ ] AC6 Each invalid fixture throws `SpurError` `GRAMMAR_INVALID` whose problems name the JSON path of every error in the template, not only the first (AGENTS.md "Validate every external input with Zod at the boundary").
- [ ] AC7 Deterministic: importing the same template twice gives deep-equal output, and the golden expected JSON is byte-equal after serialization (canonical output).
- [ ] AC8 The importer's envelope records are deep-equal to the ISA, GS, ST, SE, GE and IEA records of the x12 sample grammar, so the two cannot drift (REQ-GRM-012).
- [ ] AC9 End to end (test in `packages/edi-core/test`): an interchange with two transaction sets of an imported invented set parses through the WP-109 codec with no structure issues and round-trips to semantically equal output (REQ-GRM-006, REQ-GRM-012).
- [ ] AC10 Clean room: a test scans every template fixture and the example in the documentation for segment ids outside the envelope set and the invented ids the fixtures declare, using the same id rule as WP-109 AC8. All body segment ids in fixtures and docs are invented (REQ-GRM-012, ADR-012, section 1).
- [ ] AC11 The import module has 90% lines and branches (section 17).

## Test plan
- Write unit tests from AC1 to AC8 and AC10 in `packages/grammar/test/import-x12/`, with requirement ids in the test names.
- Golden expected grammars for the fixture templates go through the WP-101 harness, so they change only through `pnpm golden:update`.
- The end-to-end parse and round trip (AC9) lives in `packages/edi-core/test/x12-import.e2e.test.ts`, because `grammar` must not import `edi-core` (Q-035).
- A fast-check property: a generated valid template (invented ids, bounded size) always imports to a grammar that passes `validateGrammar`.

## Out of scope
- A CSV form of the template (REQ-GRM-012 allows CSV or JSON; this work package delivers JSON only).
- A command-line tool, upload through the API, storing imported grammars per tenant, and grammar screens (P5).
- Shipping or bundling any X12 transaction-set, segment, element or code-list content; consulting ASC X12 guides or any third-party translator's definitions (section 1, ADR-012). Settling X12 licensing is a G1 gatekeeper decision.
- Changes to `packages/grammar/schema` (frozen). If the template needs something the schema cannot express, raise a change request and stop.
- The X12 codec itself (WP-109); 997, 999 and TA1 (WP-308).

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
