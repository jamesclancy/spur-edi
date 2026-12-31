# WP-920: Detect a UN/EDIFACT directory's layout from its files
Phase: P9 · Packages: packages/edifact-directory (discovery, release metadata, generation inputs), tools/edifact-importer (CLI moves to discovery, nested zips, checksum report), packages/grammar-packs (tests only, if they use `releaseConfig`) · Depends on: WP-915
Requirements: REQ-GRM-011, REQ-GRM-016, REQ-GRM-021, REQ-CON-002, REQ-CON-003; Q-969, Q-1095, Q-1117, Q-1125, Q-1144 (decided 2026-12-31); spec owner's decision of 2026-12-31 (recorded in `specs/backlog/P9.md`)

## Goal
Spur reads a UN/EDIFACT directory without knowing the release in advance. `packages/edifact-directory`
finds the segment, composite, element and message directories, the code lists, the syntax rules and
the service code list from the members' names, works out the release, and checks it against the
message files' own version and release. When a role has no candidate or several, it refuses with a
typed error that lists what it found and what is missing; it never guesses. Service segments come only
from files the user supplied, and the manifest says which. Messages that use a segment no input
defines are skipped and listed, whatever the release. The hard-coded per-release table (`RELEASES`:
file names, required members, layouts, the D.01B borrowing of D.96A's service files, named
`undefinedSegments`) no longer decides anything. What is left of it is optional metadata for known
releases: label, page, download URLs and published checksums. Discovery is the single place that
decides members and layout, for the CLI importer, the grammar-packs tests and the console reader
(WP-917).

## Inputs
- `packages/edifact-directory/src`: `releases.ts` (`RELEASES`, `ReleaseConfig`, `DirectoryLayout`,
  `releaseConfig`), `members.ts` (`requiredMembers`, `readDirectoryMembers`, `generateDirectory`),
  `generate.ts` (`generatePack`, the version check, `undefinedSegmentsOf`), `service.ts`.
- `tools/edifact-importer/src`: `sources.ts` (`readSourceFiles`, `verifySources`, `directoryTexts`),
  `pack.ts` (`buildPack`, the manifest, the contract check), `fetch.ts`, `zip.ts`, `cli/import.ts`,
  `cli/fetch-import.ts`; the importer's goldens, the ZZTEST fixture and the D01B fixture tests.
- `packages/grammar-packs/test/contract/d96a-pack.test.ts`, `d01b-pack.test.ts` and `local-pack.ts`.
- Q-1117: D.96A names its batch files `TR..`, D.01B `ED..`; D.01B has no syntax rules text and no
  service code list, so the operator adds D.96A's `PART4_D.ZIP` (`D422_D.96A`) and `UNSL.ZIP`
  (`UNSL.96A`); the interactive `ID..` files are not read; UGH and UGT are undefined in D.01B.
- Draft PR #28 (WP-917, paused), for reference only: `apps/web/src/lib/grammars/edifact/archive.ts`
  decompresses only members whose suffix is a `RELEASES` release, and `read.ts` has `detectRelease`,
  `selectMembers` and the "needs the D.96A files" result. These are what WP-920 replaces; WP-920 does
  not change `apps/web`.

## Deliverables
1. **Discovery** in `packages/edifact-directory` (new `discover.ts`, no I/O), exported from the
   package index:
   - Input: directory members, each a name (any case, archive path kept), its bytes or text, and an
     optional `source` label saying where it came from (for example
     `d01b.zip > EDSD.ZIP > EDSD.01B`). Optional explicit choices: `release`, and a member name per
     role, used only to settle a refusal the caller showed to the user.
   - A name predicate, `isDirectoryMemberName(name)`, which says whether a member could fill a role.
     Readers use it to decide which archive entries to decompress, so no reader keeps its own list.
   - Roles, matched on the last path segment in upper case, by pattern and not by a list of names:
     - segment, composite, element and message directories, in both naming styles: `TRSD`, `TRCD`,
       `TRED`, `TRMD` (older batch names) and `EDSD`, `EDCD`, `EDED`, `EDMD` (newer), each with the
       `.<release>` suffix;
     - message files `<TYPE>_<version>.<release>` (six letters);
     - code lists `UNCL.<release>` and `UNCL-<n>.<release>`;
     - syntax rules `D422_<version>.<release>`, which hold UNH, UNT and UNS;
     - service code list `UNSL.<release>`.
   - Interactive files are ignored: members whose name starts with `ID` followed by `SD`, `CD`, `ED`
     or `MD`, and every member whose source path passes through an `ID..` archive. Ignored members
     are listed in the result with the reason.
   - Nested zips: discovery reads members wherever they sat in the archive tree, using `source` for
     its messages and for the interactive rule. It does not unzip; callers do.
   - The release: taken from the message files' suffix (`_D.01B` gives version `D`, release `01B`,
     id `D01B`). The segment, composite and element directories and the code lists must carry the
     same suffix. Each message file's own version and release (as the parser reads them from the
     file) must equal it. A mismatch throws a typed error naming the file, its version and release,
     and the expected ones.
   - Members with the same name and the same bytes count once. The same name with different bytes is
     two candidates.
   - Output: the release (id, version, release), the member chosen for each role and its `source`,
     the message files, the code lists, the ignored members, and the service segments' provenance.
2. **Explicit choices.** If a role has no candidate, or more than one, discovery throws a SpurError
   with a code from `packages/domain/errors.ts` (`NOT_FOUND` for missing, `CONFLICT` for ambiguous,
   unless a better existing code fits; no new code without a CR). `details` holds the role, the
   candidates found with their sources, and what is missing. The message says the same in words.
   More than one release among the message files (for example a whole D.96A download picked next to
   a D.01B one) is ambiguous until the caller passes `release`. Nothing is chosen silently.
3. **Service segments from the input only.**
   - Syntax rules and the service code list come from the members supplied. A candidate of the
     detected release wins. Otherwise exactly one candidate from another release is used, and the
     result and the manifest say so (for D.01B: `D422_D.96A` and `UNSL.96A`). Several candidates from
     other releases are ambiguous (deliverable 2).
   - If either is missing, the error names the role, the member pattern it accepts, and the archive
     it is usually in (`PART4_D.ZIP` or `PART4.ZIP` for D422, `UNSL.ZIP` for UNSL). Known-release
     metadata may add a hint, such as "D.01B: add D.96A's `PART4_D.ZIP` and `UNSL.ZIP`". The hint is
     advice only and never selects a file.
   - When the user adds the files (a second pick, or files placed next to the download), discovery
     accepts them like any other member.
   - The manifest records which member and source supplied the syntax rules and the service codes,
     as decided in Q-1144:
     - the manifest format is unchanged, and no field is added;
     - `source.serviceSegments` keeps a known release's current sentence when its service members
       are its own (D.96A), and is otherwise generated, naming each member and its source;
     - `source.files[].required` is true for a file that filled a role;
     - D01B's sentence may change, because no D01B fingerprint is recorded.
   - The `borrowed` field and its logic are removed.
4. **Gaps per message.** `generatePack` checks every message for segments that neither the segment
   directory nor the syntax rules define. Such a message is left out and listed in `skipped` with
   the missing tags, in table order, as today. The `undefinedSegments` field is removed. With the
   D.01B inputs of Q-1117, UGH and UGT give the same `skipped` as today. If every message is skipped,
   discovery refuses with the list, because that points at a missing segment directory or a parse
   fault.
5. **Checksums optional.**
   - The published checksums stay in the known-release metadata. A pure function compares
     `{ name, sha256 }` pairs supplied by the caller with them and returns per file: matches,
     differs, or unknown. The package computes no hash (no `node:crypto`; the browser hashes with
     its own Web Crypto in WP-917).
   - The CLI `fetch-import` path verifies its download against them and refuses a mismatch, as
     today.
   - `import` from a folder and the browser path report a mismatch or an unknown release, and do not
     refuse. `import` keeps its check against a pack's own existing `manifest.json`, with
     `--accept-sources`, because that check is about the local pack, not the table.
6. **Compatibility.**
   - `tools/edifact-importer` uses discovery. `import` takes `--source` (a folder, or the release
     zip itself) and an optional `--release` that acts as the explicit choice. It unpacks nested
     zips up to a fixed depth (a named constant) and reads every top-level file in the folder, so
     user-added service files are seen.
   - `fetch-import` still needs `--release`, to know what to download.
   - The manifest keeps its format. For D.96A from the published files it is byte-identical to
     today's, so the recorded `manifestSha256` still matches (Q-1144).
   - `packages/grammar-packs` tests move from `releaseConfig` to discovery where they use it.
   - `RELEASES` shrinks to optional known-release metadata (`label`, `page`, `downloads`,
     `sources`, `manifestSha256`, hint). `required`, `optional`, `layout`, `borrowed` and
     `undefinedSegments` go. For an unknown release, label and page are generated from the id
     (for example `UN/EDIFACT D.99Z directory`) and `downloads` is empty.
   - `requiredMembers` and `readDirectoryMembers(members, config)` are replaced by discovery. A thin
     wrapper may stay if a caller outside the named packages needs it; draft PR #28 is not a caller
     to keep.
7. **Docs in code.** The importer README and `--help` describe discovery, the refusals and how to
   add the service files. No guide page; WP-919 covers that.

## Acceptance criteria
- [ ] AC1 Two invented fixtures, one in the `TR..` style and one in the `ED..` style with nested zips,
  import through discovery with no release argument. A third invented release id that no table knows
  (for example `D.99Z`, invented text only) imports, and its grammars pass `validateGrammarSchema` and
  the loader (REQ-GRM-011, REQ-GRM-021).
- [ ] AC2 Every role with no candidate, and every role with two, throws the typed error. Its `details`
  list the role, the candidates with their sources, and what is missing. One test per role and per
  case. Each test asserts the code and the `details`, and fails if the check is removed or reversed
  (mutation-resistant).
- [ ] AC3 Two releases among the message files refuse without `release` and import with it.
  Suffixes that disagree between the directories and the messages refuse. A message file whose own
  version or release differs from its suffix refuses, naming the file and both values.
- [ ] AC4 An `ED..` fixture without syntax rules or service code list refuses. The message names the
  missing roles and the archives that usually hold them. With invented D.96A-style `D422_D.96A` and
  `UNSL.96A` members added, it imports, and the manifest records those members and their sources as
  the service segments' origin. With two such candidates from other releases it refuses as ambiguous.
- [ ] AC5 A fixture message that uses an invented segment no input defines is left out and listed in
  `skipped` with that tag, with no release table involved. The D01B fixture with UGH and UGT gives
  the same `skipped` as before. Inputs where every message is skipped refuse. `undefinedSegments` and
  `borrowed` no longer exist in the package (type test or grep test).
- [ ] AC6 Members inside an `ID..` archive, and `ID..` members, are ignored and listed, even when
  their names would match a role (test with an invented interactive message file).
- [ ] AC7 The importer's goldens and the ZZTEST golden pass with no golden file changed. The D96A pack
  fingerprint test and contract check pass unchanged where a local download exists, and skip without
  one. The D01B fixture tests give byte-identical grammar and code-list files, and so does the D01B
  contract check where local inputs exist (REQ-GRM-011, Q-1144).
- [ ] AC8 `fetch-import` refuses a download that differs from the published checksums. `import` from
  a folder with a changed file reports the mismatch and imports. The comparison function returns
  matches, differs and unknown (tests).
- [ ] AC9 The package still imports nothing with I/O: the boundary lint and the esbuild browser bundle
  test of WP-915 pass, and the bundle has no Node built-in (REQ-CON-002).
- [ ] AC10 Fixtures and tests hold invented directory text only. No UNECE file, name, description or
  code value is committed, and no test reads real data except the existing checks that skip without a
  local download (Q-1095).

## Test plan
- Unit tests for discovery in `packages/edifact-directory`, with fixtures built in the tests from
  invented text: both naming styles, the invented third release, nested sources, interactive members,
  duplicates, every refusal.
- Importer tests: the CLI over a folder and over a zip, the checksum report, goldens unchanged.
- grammar-packs contract tests unchanged in outcome.

## Out of scope
- `apps/web`: the browser reader moves to discovery in WP-917, and the dialog in WP-918.
- A source for UGH and UGT (Q-1117 follow-up).
- Recording the D01B `manifestSha256`.
- New error codes or any frozen contract; a needed change goes to a CR.
- Changing WP-917's draft PR #28.

## Frozen contracts
None. `packages/grammar/schema` and `packages/domain/errors.ts` are read only.

## Size
About 900 to 1,400 changed lines, a third of them tests and fixtures.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
