# WP-111: EDIFACT directory importer and D96A pack
Phase: P1 · Packages: tools/edifact-importer, packages/grammar-packs · Depends on: WP-006, WP-108
Requirements: REQ-GRM-011, REQ-GRM-015, REQ-GRM-016, REQ-CL-002, REQ-GRM-001; section 9 grammar document; section 1 clean-room rules

## Goal
`tools/edifact-importer` reads the UNECE UN/EDIFACT D.96A directory files (messages, segments, composites, data elements and code lists) and generates one grammar per message plus the code lists, carrying the directory's names and descriptions into `title`, `description` and code meanings. The generated D96A pack is committed in `packages/grammar-packs` with a manifest naming the source release, and regenerating it gives byte-identical output.

## Inputs
- REQ-GRM-011, REQ-GRM-015 (descriptions are Markdown up to 4,000 characters), REQ-GRM-016, REQ-CL-002; section 9 field types (EDIFACT `a`, `n`, `an` representations map to `A`, `R`, `AN`; `n` is a decimal with an explicit decimal mark, so `R`, not the X12-style `N`).
- WP-006 `grammar.v1.json`, `parseGrammar`, and the hand-written ORDERS sample for comparison.
- WP-108 EDIFACT codec, used to prove generated grammars parse real-shaped interchanges.
- The UNECE D.96A directory files (allowed source, section 1). Q-031 (decided, point 1 amended 2026-12-22): the UNECE files are not committed. A script downloads them into a git-ignored cache (or takes `--source <dir>` with files downloaded by hand), checks their SHA-256 against the manifest and runs the import; the PR states the UNECE source URLs.
- Q-018 (decided): the section 9 example is a shape, not a complete grammar; generated grammars must pass `parseGrammar`, including the rule that every structure record exists in `records`.

## Deliverables
- `tools/edifact-importer/`: a fetch-and-import script (`pnpm --filter @spur/edifact-importer fetch-import -- --release D96A`) that downloads the D.96A directory and the syntax version 3 service directory into a git-ignored cache, verifies their checksums, and runs the import; a CLI (`pnpm --filter @spur/edifact-importer import -- --release D96A --source <dir> --out <dir>`) and library with parsers for the directory's message structure, segment, composite, data element and code list files; a generator that maps segment groups to `group` nodes (the trigger segment first), status M/C and repeats to `min`/`max`, element representations to field types and lengths, and coded elements to `codes` references.
- Service segments `UNH` and `UNT` included in every message grammar, from the UNECE syntax service directory for syntax version 3, recorded in the manifest (Q-031).
- Generated grammars as JSON in `packages/grammar-packs/edifact/D96A/` and code lists next to them, one JSON file per list in the Q-031 format `{ code, name, columns: ["meaning"], entries: { "<code>": { "meaning": "..." } } }`, with `envelope: { kind: edifact, documentStart: UNH, documentEnd: UNT }` and directory `title` and `description` on messages, groups, segments, composites and elements (REQ-GRM-016).
- `packages/grammar-packs/edifact/D96A/manifest.json`: source release, source URLs, source file names and SHA-256 checksums, importer version, and the SHA-256 of every generated file.
- A check (`test:contract` in grammar-packs) that always verifies every committed file against the manifest checksums, and, where the cached sources are present, regenerates the pack into a temporary folder and fails if any byte differs; when the sources are absent it reports the regeneration as skipped.

## Acceptance criteria
- [ ] AC1 Every message in the D.96A directory generates a grammar that passes `parseGrammar` and carries `title` and `description` on the message and on every segment and element that has them in the directory (REQ-GRM-011, REQ-GRM-016, section 18 minimum).
- [ ] AC2 Ten spot checks, spread over at least five messages (for example `ORDERS`, `INVOIC`, `DESADV`, `ORDRSP`, `PRICAT`), compare generated output with the directory text: a segment group's structure (`min`, `max`, trigger segment), a composite's sub-fields, or an element's representation and description match what the directory states (section 18 minimum "10 spot checks vs directory text").
- [ ] AC3 Code lists are generated with a meaning per code, and grammar fields that reference a coded element name the generated list in `codes` (REQ-CL-002, REQ-GRM-016).
- [ ] AC4 Reproducible: running the importer twice gives byte-identical output, and the contract check passes against the committed pack (REQ-GRM-011). With the sources absent, the checksum verification still runs and the skipped regeneration is reported.
- [ ] AC9 The fetch script refuses a downloaded file whose SHA-256 differs from the manifest, and a failed download (for example an HTTP 403 challenge page) fails with a message pointing to `--source` (tested against a local test server, not unece.org).
- [ ] AC5 The manifest names the source release and the checksum of every source and generated file (REQ-GRM-011).
- [ ] AC6 A hand-written ORDERS interchange (invented content) parses without structure issues with the generated `ORDERS` grammar through the WP-108 codec.
- [ ] AC7 No description exceeds 4,000 characters; longer directory text is cut at a sentence boundary and the manifest records which entries were cut (REQ-GRM-015).
- [ ] AC8 The importer's own code (not the generated pack) has 80% lines and branches (section 17).

## Test plan
- PR size (Q-031): the generated pack counts as committed generated files and are excluded from the roughly 1,500 changed lines; the importer code and tests must fit the limit.
- Unit tests for each directory file parser on small excerpts; snapshot tests of one generated grammar; the regeneration contract check; the spot-check suite.

## Out of scope
- D01B and other releases (REQ-GRM-011 says D96A first; later work).
- Loading generated code lists into tenants' `code_list` tables or the config snapshot (P3 and P5 work).
- X12 definition import (WP-114, per Q-030).

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
