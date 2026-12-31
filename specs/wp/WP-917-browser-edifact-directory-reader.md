# WP-917: Reading a UN/EDIFACT directory zip in the browser
Phase: P9 · Packages: apps/web (lib/grammars/edifact: zip reader, web worker, limits, release detection), pnpm-workspace.yaml and apps/web/package.json (fflate as a console dependency) · Depends on: WP-915, WP-825
Requirements: REQ-GRM-011, REQ-GRM-021, REQ-WEB-011, REQ-CON-003, REQ-SEC-010; Q-1095, Q-1117; section 17 gate 5; P7 backlog entries of 2026-12-31 (browser EDIFACT import, unzip library, web worker), moved to P9

## Goal
In a web worker, the console opens the UN/EDIFACT directory zip that a user downloaded from UNECE.
It reads nested zips, reads the data inside a self-extracting `.EXE` member when it can, and never
runs it. It refuses oversized or malicious archives, works out the release, and hands the members to
the shared parser (WP-915). The result is the list of message types, or a clear refusal. Nothing is
uploaded.

## Inputs
WP-915's package and release configurations; the X12 import's in-browser pattern (WP-825); `fflate`
(MIT, already in the workspace catalog for bundle archives; Q-069, WP-522). Using it in `apps/web` must
pass the license gate, and no other unzip library is added. The D.01B layout and the D.96A members it
borrows (Q-1117).

## Deliverables
1. A worker module that takes one or more picked files and unzips them with `fflate`.
   - It reads nested zips up to a fixed depth.
   - For an `.EXE` member, it looks for zip data inside the bytes, a local file header and end of
     central directory, and reads it if found. It never executes or evaluates the member. If no zip
     data is found, it refuses with a message that says to extract the archive with a trusted tool and
     pick the result.
2. Limits, each a named constant with a test: total uncompressed bytes, bytes per entry, entry count,
   nesting depth, and compression ratio (zip bomb). Entry names are normalised, and names with `..`,
   absolute paths or NUL are ignored. Nothing is written anywhere; members stay in memory.
3. Release detection from the member names. For D.01B, when the D.96A service members (`PART4_D.ZIP`,
   `UNSL.ZIP`, Q-1117) are missing, it asks for the D.96A zip as a second file and names the members it
   needs.
4. Output: message types and their names (from the user's own file, shown in that browser only),
   `skipped` messages with their reason (UGH and UGT, Q-1117), and handles to build a grammar and its
   code lists for one message through WP-915.

## Acceptance criteria
- [ ] AC1 An invented directory zip built in the test from fixture text, with nested zips, lists its
  invented message types. A D.01B-layout fixture without the D.96A members asks for them by name
  (Q-1117).
- [ ] AC2 An `.EXE` member that holds zip data is read without being executed. One that holds none is
  refused with the message from deliverable 1 (test).
- [ ] AC3 A zip over each limit is refused with a typed reason before the work exceeds that limit.
  Tests cover a ratio bomb, too many entries, nesting too deep, and a `../` name (REQ-CON-003).
- [ ] AC4 Nothing goes over the network: a test spies on `fetch` and `XMLHttpRequest` during a read.
  Parsing runs in the worker, not on the main thread.
- [ ] AC5 The license gate and osv-scanner pass with `fflate` in `apps/web`, and the lockfile gains no
  other package (section 17 gate 5, REQ-SEC-010).
- [ ] AC6 Fixtures are invented directory files built in the tests, and no UNECE file or text is
  committed. A real-data check runs only against a local download, and skips without one (Q-1095).

## Test plan
Vitest unit tests for the reader and limits, run in the worker environment or happy-dom; fixture zips
built in the tests.

## Out of scope
The dialog and saving (WP-918); releases other than D96A and D01B; other archive formats.

## Frozen contracts
None.

## Size
About 900 to 1,300 changed lines.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
