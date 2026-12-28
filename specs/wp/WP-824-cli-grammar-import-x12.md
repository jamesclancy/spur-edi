# WP-824: `spur grammar import-x12` in the CLI
Phase: P8 · Packages: apps/cli · Depends on: WP-114, WP-120, WP-205
Requirements: REQ-GRM-020, REQ-GRM-012, REQ-CON-003; ADR-012; P8 backlog entry 1

## Goal
`spur grammar import-x12 <template> --out <file.yaml>` turns a customer-supplied X12 definition in the
REQ-GRM-012 CSV or JSON template into grammar YAML that `validateGrammarSchema` accepts. It exits 0 on
success, 1 with the template's problems (row, field, message) and 2 for usage errors, the exit codes the
CLI already uses.

## Inputs
`importX12Definition`, `parseX12Template` and `x12TemplateSchema` from `@spur/grammar`; the invented
sample `packages/grammar-packs/samples/x12/ZZ_DEMO_ORDER.sample.yaml` and the template fixtures under
`packages/grammar/test/import-x12/`; `apps/cli/src/main.ts` usage and exit conventions.

## Deliverables
1. The `grammar` command group with `import-x12` (`--out`, `--force` to overwrite, `--json` for
   machine-readable problems).
2. Usage text and `spur grammar --help`.
3. README section in `apps/cli`.

## Acceptance criteria
- [ ] AC1 Importing each invented template fixture writes YAML that `validateGrammarSchema` accepts and
  that equals the importer library's own output (REQ-GRM-020).
- [ ] AC2 A template with a bad row exits 1 and prints row, field and message; `--json` prints the same
  as JSON.
- [ ] AC3 An existing `--out` file is not overwritten without `--force` (exit 2); the write is atomic
  (temporary file then rename).
- [ ] AC4 Missing arguments exit 2 with usage.
- [ ] AC5 Tests and fixtures use invented transaction sets only (ADR-012, Q-007).

## Test plan
CLI tests with the in-memory file system pattern the CLI already uses, on the existing invented
fixtures.

## Out of scope
Console import (WP-825); server-side import (not planned).

## Frozen contracts
None.

## Size
About 400 to 600 changed lines.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
