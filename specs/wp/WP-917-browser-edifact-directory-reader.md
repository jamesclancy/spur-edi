# WP-917: Reading a UN/EDIFACT directory zip in the browser
Phase: P9 · Packages: apps/web (lib/grammars/edifact: zip reader, web worker, limits, the call to WP-920's discovery), pnpm-workspace.yaml and apps/web/package.json (fflate as a console dependency) · Depends on: WP-915, WP-920, WP-825
Requirements: REQ-GRM-011, REQ-GRM-021, REQ-WEB-011, REQ-CON-003, REQ-SEC-010; Q-1095, Q-1117, Q-1138, Q-1139; section 17 gate 5; re-scoped by the spec owner's decision of 2026-12-31 (WP-920: layout detected from the files, no release table); P7 backlog entries of 2026-12-31 (browser EDIFACT import, unzip library, web worker), moved to P9

## Goal
In a web worker, the console opens the UN/EDIFACT directory zip that a user downloaded from UNECE.
It reads nested zips, reads the data inside a self-extracting `.EXE` member when it can, and never
runs it. It refuses oversized or malicious archives and hands the members to the shared package's
discovery (WP-920), which alone decides the release, the layout and which members fill each role.
The result is the list of message types, discovery's refusal (what was found, what is missing), or a
limit refusal. Nothing is uploaded. This package keeps no list of releases, file names or borrowed
members.

Draft PR #28 was paused when this package was re-scoped. Its generic parts carry over: `zip.ts`,
`limits.ts`, `names.ts`, the `.EXE` handling and nested zips in `archive.ts`, the worker, the handler
and the client. The parts tied to `RELEASES` are replaced by discovery: the suffix filter in
`archive.ts`, and `detectRelease`, `selectMembers` and the "needs the D.96A files" result in
`read.ts`. The test helper that maps members to UNECE archives builds fixture zips without a release
table.

## Inputs
WP-915's package and WP-920's discovery, name predicate and checksum comparison; the X12 import's in-browser pattern (WP-825); `fflate`
(MIT, already in the workspace catalog for bundle archives; Q-069, WP-522). Using it in `apps/web` must
pass the license gate, and no other unzip library is added. The D.01B layout (Q-1117), as an example of
a download that needs service files added; Q-1138 and Q-1139 as raised on PR #28.

## Deliverables
1. A worker module that takes one or more picked files and unzips them with `fflate`.
   - It reads nested zips up to a fixed depth. It decompresses only entries that are archives or that
     WP-920's `isDirectoryMemberName` accepts, and passes each member's archive path as `source`.
   - For an `.EXE` member, it looks for zip data inside the bytes, a local file header and end of
     central directory, and reads it if found. It never executes or evaluates the member. If no zip
     data is found, it refuses with a message that says to extract the archive with a trusted tool and
     pick the result.
2. Limits, each a named constant with a test: total uncompressed bytes, bytes per entry, entry count,
   nesting depth, and compression ratio (zip bomb). Entry names are normalised, and names with `..`,
   absolute paths or NUL are ignored. Nothing is written anywhere; members stay in memory.
3. Discovery, not detection. The members go to WP-920's discovery.
   - A missing-role refusal becomes a "needs files" result. It names the roles and the archives
     discovery says usually hold them, plus any known-release hint (for D.01B, D.96A's `PART4_D.ZIP`
     and `UNSL.ZIP`, Q-1117). The user can add files in a second pick, and the read runs again over
     all picked files.
   - An ambiguous refusal becomes a "choose" result listing the candidates. The caller passes the
     choice back to discovery. The reader never picks one itself.
   - Duplicate handling follows discovery (WP-920 deliverable 1).
4. Checksums: the worker hashes each picked file with Web Crypto and passes the hashes to WP-920's
   comparison. A file that differs from a known release's published checksum, or a release with no
   known checksums, is reported in the result and not refused.
5. Output: the release, message types and their names (from the user's own file, shown in that
   browser only), `skipped` messages with their missing segments, ignored entries (unsafe names,
   programs, interactive files), the service segments' origin, and handles to build a grammar and its
   code lists for one message through WP-915.

## Acceptance criteria
- [ ] AC1 Invented directory zips built in the test from fixture text, with nested zips, list their
  invented message types: one in the `TR..` style, one in the `ED..` style, and one of an invented
  release that no table knows. An `ED..` fixture without syntax rules or service code list gives the
  "needs files" result naming the missing roles. Adding invented service members as a second file
  then reads, and the result shows their origin (WP-920).
- [ ] AC1b Ambiguous inputs (two releases, or two candidates for one role) give the "choose" result.
  Passing the choice reads. No module under `apps/web/src/lib/grammars/edifact` imports `RELEASES`
  or names a release id, archive name or member name of a release (test).
- [ ] AC2 An `.EXE` member that holds zip data is read without being executed. One that holds none is
  refused with the message from deliverable 1 (test).
- [ ] AC3 A zip over each limit is refused with a typed reason before the work exceeds that limit.
  Tests cover a ratio bomb, too many entries, nesting too deep, and a `../` name (REQ-CON-003).
- [ ] AC4 Nothing goes over the network: a test spies on `fetch` and `XMLHttpRequest` during a read.
  Parsing runs in the worker, not on the main thread.
- [ ] AC5 The license gate and osv-scanner pass with `fflate` in `apps/web`, and the lockfile gains no
  other package (section 17 gate 5, REQ-SEC-010).
- [ ] AC5b A picked file whose hash differs from a known release's published checksum is reported in
  the result, and the read goes on (test).
- [ ] AC6 Fixtures are invented directory files built in the tests, and no UNECE file or text is
  committed. A real-data check runs only against a local download, and skips without one (Q-1095).

## Test plan
Vitest unit tests for the reader and limits, run in the worker environment or happy-dom; fixture zips
built in the tests.

## Out of scope
The dialog and saving (WP-918); deciding members or layout outside WP-920's discovery; other archive
formats.

## Frozen contracts
None.

## Size
About 900 to 1,300 changed lines.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
