# WP-120: X12 transaction set id and version in the grammar schema (CR-028)
Phase: P1 · Packages: packages/grammar (schema, loader, X12 importer), packages/edi-core (X12 reader), packages/grammar-packs (x12 sample) · Depends on: WP-109, WP-114
Requirements: REQ-GRM-001, REQ-GRM-012, REQ-GRM-005; CR-028 (approved 2026-12-23); Q-214 (decided)

## Goal
Apply CR-028. The frozen grammar schema gains two optional, X12-only properties, so an imported
X12 grammar stores its transaction set id (ST01) and X12 version as data, the X12 reader can check
ST01, and customer grammars stop carrying the sample's demo-set ST01 notes.

CR-028 is approved, so this work package may edit `packages/grammar/schema/grammar.v1.json`, and
only as CR-028 describes.

## Inputs
- CR-028 and Q-214 with their decisions; section 9 (grammar document, per-editype extras, as amended).
- WP-114's importer in `packages/grammar/src/import/x12/` and its `SPEC-Q-214` markers.
- WP-109's X12 reader in `packages/edi-core/src/codecs/x12/`.
- The x12 sample grammar `packages/grammar-packs/samples/x12/ZZ_DEMO_ORDER.sample.yaml`.

## Deliverables
- **Schema:** `$defs/syntax` gains `transactionSetId` (string, pattern `^[A-Z0-9]{3}$`) and `x12Version` (enum `00401`, `00501`), both optional, exactly as CR-028 gives them. Regenerate anything generated from the schema (types, API reports) through the normal scripts.
- **Loader:** a grammar whose editype is not `x12` and sets either property is rejected with a `SpurError` naming the property.
- **Importer:** writes both from the template into `syntax`; the `TRANSACTION_SET` group's documentation no longer carries them. Retire both `SPEC-Q-214` markers.
- **Reader:** when the grammar sets `transactionSetId`, each ST01 that differs is a `PARSE_STRUCTURE` issue for that transaction set, reported at the grammar's `codes` strictness (error stops that set, warning keeps it).
- **Sample:** the x12 sample sets both properties for its demo set, and its ST01 `example` and `notes` become generic, so WP-114 AC8's deep-equal envelope records no longer carry demo text.

## Acceptance criteria
- [ ] AC1 Every existing grammar in the repo, packs and test fixtures still loads unchanged (REQ-GRM-001).
- [ ] AC2 Schema tests: valid values load; a lowercase or 4-character `transactionSetId`, an unknown `x12Version`, and either property on an EDIFACT, CSV, fixed, XML or JSON grammar are rejected with the property named (REQ-GRM-001, CR-028).
- [ ] AC3 The importer writes `syntax.transactionSetId` and `syntax.x12Version` from the template, and WP-114's tests, including AC8's envelope deep-equal, pass (REQ-GRM-012).
- [ ] AC4 An imported grammar's ST01 field carries no `ZZ1` example or demo-set note (Q-214).
- [ ] AC5 Reader: an interchange whose second transaction set has the wrong ST01 reports `PARSE_STRUCTURE` on that set only, as an error or a warning per the `codes` strictness, and a grammar without `transactionSetId` performs no check (REQ-GRM-005, CR-028).
- [ ] AC6 Golden and property suites (WP-112) pass; any golden change goes through `pnpm golden:update` and the PR explains it.

## Out of scope
- Using `x12Version` to pick envelope rules at write time (later envelope work).

## Size
About 300 to 600 changed lines.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
