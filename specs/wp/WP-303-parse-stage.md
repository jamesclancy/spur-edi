# WP-303: Parse stage: splitting, `.cdx` chunk objects, partner resolution
Phase: P3 · Packages: packages/engine (parse, chunk objects) · Depends on: WP-301, WP-102, WP-108, WP-109, WP-110, WP-117, WP-012
Requirements: REQ-ENG-020..027, REQ-ENG-008, REQ-BLOB-001, REQ-BLOB-004, REQ-BLOB-005, REQ-TRK-004, REQ-PRT-001, REQ-PRT-002, REQ-GRM-004, REQ-GRM-005; section 8 stage 2 "Parse"; section 7 object layout `proc/`; Q-191, Q-218, Q-249, Q-214

## Goal
The process job's first step turns a received file into `document` artifacts. It finds the inbound leg for the file's channel, takes the editype from the leg or sniffs it (WP-302 `sniffEditype`), decodes the charset, scans the envelope, and splits the file into documents. EDI documents are tokenized one byte range at a time with the interchange's separators and charset, so only one document's tree is live and only one document counts against the node cap (Q-218, Q-191). Splitting follows the Q-249 rule: split at the grammar's `envelope.documentStart` only when that record is a top-level record of the grammar's structure; otherwise the file is one document. Partners are resolved from envelope identifiers through the config snapshot (REQ-PRT-001), or from the leg's fixed partners for non-EDI input (REQ-PRT-002). Each document becomes an inbound `document` artifact at stage `parsed`, pointing at its byte range in the inbound file; its tree is a record in the chunk object `proc/.../<fileArtifactId>/<chunkNo>.cdx` (REQ-BLOB-004, REQ-BLOB-005). Parse, structure and field errors put the document (or the file, for envelope errors) in `error` with the codec's code and issue locations.

This package also defines the `.cdx` format: a writer the process job fills during its one pass and writes once at the end (so translate outputs land in the same object, WP-305), and a reader that fetches one record with one ranged GET (WP-504 reads trees with it).

## Inputs
- Section 8 stage 2 and REQ-ENG-008; section 7 object layout and REQ-BLOB-001, 004, 005; REQ-TRK-004 (items under 100 KB; trees always go to S3); section 12 REQ-PRT-001, 002; section 9 REQ-GRM-004, 005.
- `@spur/edi-core`: `createCodecRegistry`, `parseDocument`, `tokenizeEdifact` (a bare message is read with the grammar's separators and charset), `tokenizeX12`, `scanEdifactEnvelope`, `scanX12Envelope`, `InterchangeInfo` and `DocumentBoundary` byte ranges, the WP-110 field validator and issue model, WP-117 lighter envelope details.
- `@spur/grammar` loader (WP-102) for the effective grammar from the snapshot's grammars (tenant grammar over shared pack).
- `packages/script-runtime/src/test-bench/documents.ts` (`parseDocuments`): the Q-249 split rule as built for the bench. Reuse it or move the rule into a shared helper; the bench, `parseSample` and the parse stage must use one rule (Q-249).
- WP-301 framework; WP-302 `sniffEditype`; `CompiledConfig` routes, inbound legs, partners with identifiers, grammars.
- Decisions: Q-218, Q-191, Q-249; Q-214 (X12 ST01 and version stay as today until CR-028 is applied).

## Deliverables
- `src/cdx/`: `CdxWriter` (append a record: kind `tree` or `output`, artifact id, JSON body; each record an independent zstd frame from `node:zlib`; `finish()` gives the bytes with an index header of record offsets) and `readCdxRecord(blobs, ref)` (one ranged GET of offset and length, then decompress). A short format note in the package README: header layout, versioning, record framing. Limits: at most 500 records and 16 MB per object (REQ-BLOB-004); the writer refuses more.
- `src/parse/`: the parse step of the process job:
  - inbound leg lookup by channel id (first match by `seq`), editype from the leg or `sniffEditype`; no leg or no editype is `CONFIG_INVALID` on the file;
  - grammar choice from the leg's message type, or from the envelope's message type for EDI;
  - EDI: envelope scan, then one tokenize and tree build per document byte range (Q-218), with the Q-249 split rule; non-EDI: the whole file, or the chunk's range, as one document unless the grammar splits it;
  - the `chunk` field of the job, when present, limits the step to the documents inside that byte range, and the chunk object is numbered by the chunk index; without it, the file is chunk 0. A chunk job names the chunk's own child `file` artifact (Q-259, WP-302): `<fileArtifactId>` in the chunk object's key is the root file's id, envelope data comes from the root file's bytes, and the documents are children of the chunk artifact;
  - partner resolution: EDIFACT UNB sender and recipient with qualifiers, X12 ISA05/06 and ISA07/08, then GS02/03, looked up in the snapshot's partner identifiers; unknown identifiers follow the leg's `unknownPartnerPolicy` (`error` gives `PARTNER_UNKNOWN`, `accept` leaves the partner unset); non-EDI uses the leg's fixed partners;
  - document artifacts with `blob` (file key, offset, length), `tree` (chunk key, offset, length), editype, message type, partners, control reference (UNH 0062, ST02), test flag from the envelope;
  - errors: `PARSE_SYNTAX`, `PARSE_STRUCTURE`, `FIELD_INVALID`, `ENVELOPE_INVALID` with issue locations in `error.details`; details over 4 KB go to S3 with a pointer (REQ-TRK-004);
  - metrics `DocumentsParsed`.
- The process job handler skeleton that runs parse and then hands parsed documents to the next steps (translate and envelope register into it in WP-305 and WP-306). Until those land, parsed documents stay at stage `parsed`.

## Acceptance criteria
- [ ] AC1 An EDIFACT interchange with three ORDERS messages gives three document artifacts whose `blob` ranges, read back, are exactly the UNH..UNT bytes of each message (section 18 minimum "byte-range documents", REQ-BLOB-004).
- [ ] AC2 The X12 sample interchange whose grammar models the whole interchange (`ZZ_DEMO_ORDER`) gives one document; an EDIFACT grammar whose structure starts at UNH splits at UNH (Q-249).
- [ ] AC3 A document's tree is read back with one ranged GET through `readCdxRecord`, and equals the tree `parseDocument` builds for the same bytes (REQ-BLOB-005).
- [ ] AC4 The `.cdx` object starts with an index header of record offsets; each record decompresses alone; the writer refuses a 501st record and a body that would pass 16 MB (REQ-BLOB-004, REQ-BLOB-005).
- [ ] AC5 A file whose total node count is over `MAX_TREE_NODES` but whose every document is under it parses; a single document over the cap fails that document only (Q-218, Q-191).
- [ ] AC6 A job with `chunk { index: 1, offset, length }` creates only the documents in that range, as children of the chunk artifact the job names, and writes `<fileArtifactId>/1.cdx` under the root file's id. The three chunk jobs of one file together give every document exactly once (REQ-ENG-008, Q-259).
- [ ] AC7 Sender and receiver resolve from UNB and from ISA then GS identifiers; an unknown identifier gives `PARTNER_UNKNOWN` under policy `error` and an unset partner under `accept`; CSV input takes the leg's fixed partners (REQ-PRT-001, REQ-PRT-002).
- [ ] AC8 A syntax error, a structure error and an invalid field each give the document `error` with the matching code and an issue path; a broken envelope gives the file `error` with `ENVELOPE_INVALID` (REQ-GRM-004).
- [ ] AC9 A leg with editype absent sniffs EDIFACT, X12, XML and JSON correctly (section 8 stage 2).
- [ ] AC10 Re-running the parse job after a crash creates no duplicate document artifacts and writes no second chunk object (REQ-ENG-004, REQ-BLOB-001).
- [ ] AC11 The bench (`parseDocuments`) and the parse stage split the same inputs the same way (Q-249; one shared rule).

## Test plan
- Unit tests in `packages/engine/test/parse/` and `test/cdx/` with fixtures from `packages/test-fixtures` (EDIFACT D96A ORDERS, X12 demo canonical, CSV, JSON samples) and the memory adapter set.
- A generated large EDIFACT interchange for AC5 (built in the test, not committed).

## Out of scope
- Inbound control-number recording and its duplicate policy, passthrough routes (WP-303b). Acknowledgement generation (WP-308). Translate (WP-305).
- Codec changes: Q-218 says none are needed. If one turns out to be, raise a question.
- Changing the grammar schema for X12 ST01 (CR-028).

## Size
About 1,450 lines with tests. If it runs over, move AC7's partner resolution into WP-303b and keep fixed-partner resolution here.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
