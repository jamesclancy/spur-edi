# WP-316: Chunks for large JSON arrays (Q-265)
Phase: P3 · Packages: packages/engine (chunk planner, parse), packages/edi-core (JSON element scan, only if the codec has none) · Depends on: WP-302, WP-303
Requirements: REQ-ENG-008, REQ-ENG-004, REQ-BLOB-004, NFR-06; Q-249, Q-259, Q-265 point 2

## Goal
A JSON file whose top-level array has more than 500 elements, or that is larger than 4 MiB, is split into chunk jobs by element ranges instead of failing with `FILE_TOO_LARGE`. Each element that the Q-249 split rule makes a document is processed exactly once.

## Inputs
- Q-265 (decided by the spec owner, 2026-12-23), point 2: the chunk planner cuts JSON arrays by element ranges.
- WP-301 `planChunks` and its limits (500 documents, 4 MiB); WP-302 fan-out with one child `file` artifact per chunk (Q-259); WP-303 parse stage and the shared Q-249 split rule.

## Deliverables
- A scan that finds the byte range of each element of a top-level JSON array without building trees, correct for nested values, strings with brackets, commas and escapes, whitespace and a BOM.
- `planChunks` cuts JSON arrays with that scan, under both limits. An element over 4 MiB is its own chunk. A file whose top level is not an array stays one chunk.
- The parse stage reads a JSON chunk's range as the elements in it, with document indexes and byte ranges relative to the whole file. If a grammar reads the array as one document, the file is handled as Q-265 point 3 says for X12: the first chunk job parses it whole and the others end `ok` with no documents.
- The `SPEC-Q-265` marker for point 2 is removed.

## Acceptance criteria
- [ ] AC1 An array of 1,200 small objects gives 3 chunks of at most 500 elements, and the jobs together create 1,200 documents, each once, with the right byte ranges (REQ-ENG-008).
- [ ] AC2 An array over 4 MiB with few elements is cut under 4 MiB per chunk, except that a single larger element is a chunk alone.
- [ ] AC3 A property test over generated arrays (nested values, escaped quotes, brackets and commas in strings, whitespace) gives element ranges that parse to exactly the elements `JSON.parse` gives.
- [ ] AC4 A malformed array fails the file with `PARSE_SYNTAX` and creates no documents.
- [ ] AC5 An array of 500 elements under 4 MiB, and a top-level object, still give one chunk.
- [ ] AC6 A re-run of any chunk job creates no duplicate documents (REQ-ENG-004).

## Test plan
- Unit and property tests in `packages/engine/test/` with generated inputs, not committed as fixtures.

## Out of scope
- Chunking CSV, fixed-width and XML files. The file size cap (NFR-06).

## Size
About 500 lines with tests.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
