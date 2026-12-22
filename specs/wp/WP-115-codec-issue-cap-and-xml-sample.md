# WP-115: Issue cap for every codec and the XML sample grammar fix
Phase: P1 · Packages: packages/edi-core, packages/grammar-packs (XML sample only), packages/test-fixtures · Depends on: WP-104, WP-105, WP-106, WP-107, WP-108
Requirements: REQ-GRM-004 (as amended by Q-183: 1,000 issues plus one summary issue, stopping issue kept, conservative node bound per streaming codec), REQ-GRM-005, REQ-GRM-006, REQ-GRM-012; section 9 XML extras (`root`, `namespaces`); Q-183 and Q-166 (decided)

## Goal
Every codec follows the Q-183 rule of REQ-GRM-004. A parse keeps at most 1,000 issues; later ones are counted into one summary issue at the end, carrying the worst severity of those it counts; the issue that stops reading is always kept, past the limit too. Every streaming codec bounds the tree node count itself, stopping a little before `MAX_TREE_NODES`, never after. The EDIFACT, X12 and XML codecs already follow the rule. The fixed-width codec bounds its issues by `MAX_TREE_NODES` today, and the CSV and JSON codecs keep every issue. The XML sample grammar in `packages/grammar-packs/samples/xml/` uses prefixed ids, so it parses its own examples (Q-166).

## Inputs
- Section 9 REQ-GRM-004 and REQ-GRM-005 as amended on the `docs-question-decisions` branch (PR #56).
- Q-183 decision (issue cap, conservative node bound) and Q-122 (codecs never build a tree `parseTree` would reject).
- Q-166 decision: grammar ids are prefixed (`acme:Header`); the empty prefix `""` is the default namespace.
- `packages/edi-core/src/codecs/edifact/issue-log.ts` (`IssueLog`, `MAX_EDIFACT_ISSUES`), the X12 and XML caps, `packages/edi-core/src/codecs/fixed/reader.ts` and `layout.ts` (`FIXED_LIMITS`, `SPEC-Q-183`).
- The golden copy `packages/test-fixtures/xml/acme_order_v1.grammar.yaml`, which already has the prefixed shape.

## Deliverables
- A shared issue log in `packages/edi-core/src/codecs/` (moved from the EDIFACT `IssueLog`, same behaviour) with a `MAX_CODEC_ISSUES = 1000` constant. EDIFACT imports it from the new place. Migrating the X12 and XML caps onto it is optional and only if it stays behaviour-neutral.
- Fixed-width codec: `FIXED_LIMITS.maxIssues` is replaced by the shared log. Issues past 1,000 go into the summary and no longer stop tokenizing; the node bound (`maxNodes`) and its stopping `PARSE_STRUCTURE` error stay. Remove the issue part of the `SPEC-Q-183` comments; the node bound comments may keep pointing at Q-183.
- CSV codec: tokenizer and reader issues go through the shared log. If the CSV reader has no node bound, add a conservative one as the fixed-width codec does (one node per record plus the groups the record can open), stopping with `PARSE_STRUCTURE`, line number and byte offset.
- JSON codec: grammar mode and schemaless issues go through the shared log. The schemaless reader keeps its exact node count; grammar mode gets a conservative bound if it has none.
- Writers (`write` for every codec) keep at most 1,000 issues plus the summary as well.
- XML sample grammar `packages/grammar-packs/samples/xml/acme_order_v1.sample.yaml`: `root`, record ids and element field ids prefixed with the declared `acme` prefix (attribute fields stay `@name`), matching its examples; the manifest entry (and its checksum, if it has one) updated. The golden copy in `packages/test-fixtures/xml/` is removed and the XML golden test loads the sample instead, through `pnpm golden:update` if any golden output changes.

## Acceptance criteria
- [ ] AC1 For each of the CSV, fixed-width and JSON (grammar mode and schemaless) codecs, an input with 1,500 field-level problems yields exactly 1,000 issues plus one summary issue last, whose message counts the 500 suppressed issues and whose severity is the worst among them (REQ-GRM-004, Q-183).
- [ ] AC2 The issue that stops reading (node bound, record cap or a malformed line that ends tokenizing) is kept after the 1,000 others and before the summary, for the fixed-width and CSV codecs (REQ-GRM-004, Q-183).
- [ ] AC3 A fixed-width input with more than `MAX_TREE_NODES` issues no longer stops at the issue count: tokenizing goes on until the node bound or the end of input. The existing node bound test (`SPEC-Q-183 node bounds count the groups ...`) still passes (REQ-GRM-004, REQ-CON-003).
- [ ] AC4 For each streaming codec (CSV, fixed-width, XML, EDIFACT, X12), an input whose tree would pass `MAX_TREE_NODES` stops with one `PARSE_STRUCTURE` error giving line or segment number and byte offset, and the tree built from the records kept passes `parseTree` (REQ-GRM-004, REQ-CON-003, Q-122).
- [ ] AC5 Each codec's writer, given a tree with 1,500 invalid values, returns 1,000 issues plus one summary issue (REQ-GRM-004).
- [ ] AC6 The XML sample grammar loads through the grammar schema, and every example in it parses with the XML codec with no issue of severity error. A namespaced golden case parses with the sample itself, not a copy (REQ-GRM-006, Q-166).
- [ ] AC7 The fixed-width, CSV and JSON golden cases are unchanged, and `packages/edi-core` keeps 90% lines and branches (section 17).

## Test plan
- Unit tests per codec in `packages/edi-core/test/` with generated inputs of 1,500 bad fields or lines (AC1, AC2, AC5), and one per streaming codec for the node bound (AC4).
- Update `fixed-codec.test.ts` for the removed issue bound (AC3).
- `packages/test-fixtures/test/xml.golden.test.ts` loads the sample grammar; a test in `packages/grammar-packs/test/samples.test.ts` parses every XML example (AC6).
- Test names carry ids, for example `REQ-GRM-004 Q-183 csv keeps 1000 issues and one summary`.

## Out of scope
- The EDIFACT envelope budget (WP-117) and envelope settings (WP-116).
- Changing the X12 or XML caps beyond an optional move onto the shared log.
- Any change to `packages/grammar/schema` or the tree contract (`MAX_TREE_NODES`). If one is needed, write a CR and stop.
- Other sample grammars.

## Size
About 800 to 1,100 changed lines. If it will clearly pass 1,500, finish the fixed-width move and the XML sample (AC1 to AC3 and AC6 for fixed-width), then stop and report; the CSV and JSON parts follow in a fix PR.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
