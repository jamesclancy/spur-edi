# WP-826: More UN/EDIFACT directories, loaded per message
Phase: P8 · Packages: packages/grammar-packs (local pack lookup, per-message loading, tests), tools/edifact-importer (D.01B support, invented fixtures), packages/grammar (pack source, if loading changes) · Depends on: WP-111, WP-102
Requirements: REQ-GRM-021, REQ-GRM-011, REQ-GRM-016; Q-969; Q-031; Q-1095; P8 backlog entry 1
Start condition: none for CI work. Spot checks against real directory data need a local D.01B download
(Q-969, decided 2026-12-28), which a person fetches in a browser as `tools/edifact-importer/README.md`
describes; it is never committed.
Re-scoped by Q-1095 (decided 2026-12-31): packs are generated locally, never committed.

## Goal
`tools/edifact-importer` and `packages/grammar-packs` let an operator generate D.01B (Q-969) locally
from their own UNECE download, with its own manifest, and pack files are read per message when first
needed, so cold start does not grow with the number of directories. No generated content and no
UNECE text is committed (Q-1095).

## Inputs
Q-969 and Q-1095 as answered; `tools/edifact-importer` and its README; the local-pack lookup
(`packages/grammar-packs/edifact/<release>/`, git-ignored, or `$SPUR_EDIFACT_PACKS/<release>/`) and
`packages/grammar-packs/test/local-pack.ts`; the d96a tests as the pattern for skipping without a
pack; the grammar loader's pack source (WP-102).

## Deliverables
1. Importer support for D.01B, writing the pack and its manifest into the git-ignored local pack
   folder or `$SPUR_EDIFACT_PACKS`. No generated grammar, code list, manifest of generated files or
   UNECE source file is committed (Q-031, Q-1095).
2. Per-message loading in the pack source if it does not already load lazily, and a test that a cold
   start reads no pack file.
3. Tests on invented fixtures only: a small made-up directory in UNECE file format, with invented
   tags, names, descriptions and code meanings, never copied or paraphrased from a UNECE file.
4. Tests that need real directory data skip, with a logged reason, when no local pack is present,
   as the d96a tests do.

## Acceptance criteria
- [ ] AC1 The importer turns the invented D.01B-format fixture directory into grammars that
  `validateGrammarSchema` accepts, with the fixture's names and descriptions carried over
  (REQ-GRM-016); when a local D.01B pack is present, every message in it validates, and otherwise
  the test skips.
- [ ] AC2 The local contract check compares generated files with the local manifest and regenerates
  when sources are present; it skips when no local pack or sources are present.
- [ ] AC3 Loading the grammar registry and parsing one message from a fixture pack reads no file of
  another directory (cold-start test, run on fixture packs).
- [ ] AC4 A golden parse and serialize case for one ORDERS-like message in the invented fixture
  directory passes; any golden file holds only invented text.

## Test plan
Importer tests on invented fixtures; grammar-packs tests that skip without a local pack; one golden
case on fixture data.

## Out of scope
Directories other than D.01B (Q-969). Committing any generated pack or UNECE text (Q-1095).

## Frozen contracts
None.

## Notes
- Fixtures must be invented. Do not copy UNECE names, descriptions, notes or code meanings into tests,
  goldens, comments or the PR.
- CI has no pack and cannot download from unece.org, so it runs the fixture tests only; the real-data
  checks run where a person has generated a local pack.

## Size
About 300 to 600 hand-written changed lines.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
