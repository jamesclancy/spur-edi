# WP-915: A shared, browser-safe UN/EDIFACT directory parser
Phase: P9 · Packages: packages/edifact-directory (new: directory text parsing and grammar generation, no I/O), tools/edifact-importer (now a thin Node wrapper over it), packages/biome (add the new package to the no-I/O boundary list) · Depends on: WP-111, WP-826
Requirements: REQ-GRM-011, REQ-GRM-016, REQ-GRM-021, REQ-CON-002; Q-969, Q-1095, Q-1117; P7 backlog entry of 2026-12-31 (spec owner: "move the importer's parsing into a shared browser-safe package"), moved to P9

## Goal
The parsing and generation of `tools/edifact-importer` move into a new package that runs in a browser
as well as in Node. That covers the directory files, the messages, segments, composites, elements and
code lists, the grammar and code-list output, and the `skipped` list. The CLI importer uses the new
package and produces exactly the same output as before, byte for byte. WP-917 and WP-918 can then
build the console import on it.

## Inputs
`tools/edifact-importer/src` (`directory.ts`, `message.ts`, `generate.ts`, `describe.ts`, `repr.ts`,
`text.ts`, `sources.ts`); its goldens and fingerprint tests (D96A, and the D01B fixture tests of
WP-826); Q-1117 (the D.01B file layout, and the D.96A service files that D.01B borrows); the UGH and
UGT `skipped` handling; REQ-CON-002 (packages without I/O).

## Deliverables
1. `packages/edifact-directory`, a private MIT package that imports nothing with I/O: no `node:fs`,
   `node:path`, `node:zlib` or `node:crypto`, and no network. Input is a map of member name to bytes or
   text, plus a release configuration. Output is the grammars, the code lists, the manifest data and
   `skipped`.
2. Release configurations for D96A and D01B. They name the required and optional members, and for
   D01B they say which members come from the D.96A download (Q-1117).
3. `tools/edifact-importer` keeps its CLI, downloads, checksums, zip reading and file writing, and
   calls the new package for everything else.
4. The no-I/O lint list includes the new package.

## Acceptance criteria
- [ ] AC1 The importer's existing goldens and fingerprint tests pass unchanged (the D96A fingerprint,
  the ZZTEST golden, the D01B fixture tests), and no golden file changes (REQ-GRM-011).
- [ ] AC2 The new package imports nothing with I/O: the boundary lint passes, and a test bundles it for
  the browser with esbuild and finds no Node built-in (REQ-CON-002).
- [ ] AC3 Given the invented D.01B fixture members plus the D.96A service members, the package gives
  the same grammars as the CLI path. A message that uses UGH or UGT is listed in `skipped` with its
  missing segments (Q-1117).
- [ ] AC4 A required member that is missing gives a typed error naming the member and the release.
- [ ] AC5 Tests and fixtures use invented directory text only. Real-data checks skip when no local
  download is present, as in WP-826 (Q-1095).

## Test plan
Unit tests in the new package, which take over the parser tests; the importer's tests run unchanged
over the wrapper; a bundling test.

## Out of scope
Zip reading in the browser (WP-917); the console dialog (WP-918); new releases.

## Frozen contracts
None. `packages/grammar/schema` is read only.

## Size
About 900 to 1,400 changed lines, mostly moved code.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
