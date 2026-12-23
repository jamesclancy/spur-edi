# WP-305: Translate stage: run mappings, outputs, skip and fail
Phase: P3 · Packages: packages/engine (translate), packages/domain (Q-023 transition), packages/tracking (Q-023 `completeStage`) · Depends on: WP-205, WP-204, WP-529, WP-303, WP-304
Requirements: REQ-ENG-030..038, REQ-SCR-002, REQ-SCR-003, REQ-SCR-006, REQ-SCR-007, REQ-SCR-008, REQ-SCR-009, REQ-SCR-010, REQ-PRT-003, REQ-ENG-005, REQ-ENG-007; section 8 stage 3 "Translate", "Error codes"; Q-023, Q-139, Q-246, Q-247, Q-248

## Goal
The process job translates every parsed document of its chunk in one pass. For each document it resolves the translation rule (WP-304), loads the mapping bundle from the snapshot, and runs it in the sandbox: one `ScriptSession` opened per job and reused across the chunk, a fresh context per document (REQ-SCR-002). Each output tree becomes an outbound `document` artifact at stage `translated`, stored as a record in the same `.cdx` chunk object as the input trees, and recording the mapping version id (REQ-SCR-010). Buffered side effects (counter allocations, state writes) commit in one transaction per document with the stage commit, and are dropped when the mapping fails (REQ-SCR-006). `ctx.skip()` marks the input `discarded` (Q-023); `ctx.fail()` gives `MAPPING_FAILED` with the tenant's code; sandbox errors give the `MAPPING_*` codes with `details { mappingId, versionId, line, column }` (Q-139). The receiving partner defaults to the inbound sender unless the mapping names another (REQ-PRT-003).

This package is on the end-to-end path. Chaining (`ctx.chain`) is WP-305b.

## Inputs
- Section 8 stage 3, "Artifact status" (`processing -> discarded`, Q-023), "Error codes"; section 10 REQ-SCR-002 to 010; section 12 REQ-PRT-003.
- `@spur/ports` `ScriptRuntime`, `ScriptSession`, `ScriptInput`, `ScriptResult`, `ScriptLimits`, `SideEffects`; `TrackingStore.commitSideEffects`, `completeStage`.
- `@spur/script-runtime` `createScriptHost` (WP-204: reads code lists, counters, allocations and state; never writes), the worker-thread sessions (WP-529), and its README for memory per session (Q-247: about 18 MB plus 16 MB plus `memoryBytes` of WebAssembly memory, 80 MB at the 64 MB default).
- WP-303 process job skeleton, parsed documents and `CdxWriter`; WP-304 `resolveTranslation`.
- Decisions:
  - Q-023: add `processing -> discarded` to `STATUS_TRANSITIONS` and let `completeStage` accept it, removing the `SPEC-Q-023` marker in `packages/tracking/src/store.ts`.
  - Q-246: chained documents count towards `maxOutputDocuments` (the runtime enforces it; the stage maps the outcome to `MAPPING_LIMIT`).
  - Q-248: the runtime bounds a host read at 10 s and rejects with `INTERNAL`; this stage's script host must also time out its store reads well before that and turn a timeout into a rejected read.
  - Q-139: `MAPPING_*` error details.
  - Q-265 (decided by the spec owner, 2026-12-23): point 1, a chunk object holds at most 500 `tree` records; `output` records count only towards the 16 MB limit. Point 2, JSON arrays are cut by element ranges (WP-316). Point 3, the reading is kept.
  - Q-261 (decided 2026-12-23): side effects are committed before payload objects and children, so a retry after a moved counter stores the number it was allocated.

## Deliverables
- **First step, Q-261:** `commitStage` in `packages/engine/src/commit.ts` follows the amended REQ-ENG-005 order: side effects, payload objects, children, next jobs, flip. Remove the `SPEC-Q-261` marker, change the contention test in `test/framework/crash.test.ts` to the fixed behaviour, update the step order in the WP-301 crash tests, and correct the README (commit order, re-run gaps, and the rule against counter values in payloads).
- **Q-265:** `CdxWriter` counts only `tree` records towards the limit of 500 and keeps the 16 MB limit for all records. Update the WP-303 AC4 test, remove the `SPEC-Q-265` marker for point 1, and set `specs/questions/Q-265.md` to answered with the decision above. Its point 3 markers become plain comments; the point 2 marker stays for WP-316.
- `src/translate/`: the translate step of the process job:
  - the rules and groups are validated and indexed once per snapshot version, not once per document (the review of #167 measured about 2.3 ms per document with 500 rules);
  - per document: `resolveTranslation`; `NO_TRANSLATION` puts the document in `error`;
  - bundle lookup by `mappingVersionId` in the snapshot (`CompiledMappingBundle`); a missing bundle is `CONFIG_INVALID`;
  - `ScriptInput` from the document tree (read back from the chunk writer, not re-parsed), the route code, partners, envelope (control reference, test flag, sender and receiver identifiers), `chainDepth: 0`, and a `randomSeed` derived from the artifact id so re-runs are byte-identical (REQ-SCR-009);
  - default `ScriptLimits` from REQ-SCR-003 (64 MB, 5 s CPU, 1 MB stack, 10,000 output documents, chain depth 5, 1,000 state writes);
  - one session per job, opened lazily on the first document that needs it, closed in `finally`;
  - a script host from `createScriptHost` over a tracking reader whose reads time out (default 5 s, below the runtime's 10 s bound) and reject (Q-248);
  - outcome mapping: `ok` gives outputs plus emitted documents as outbound `document` artifacts (direction `out`, stage `translated`, `mappingVersionId`, `businessRef`, `toPartnerId` from `emit` options or the inbound sender); `skip` gives `discarded` with the reason as an event; `fail` gives `error` `MAPPING_FAILED` with `tenantCode`; `error` gives the same code with source location details; an empty `ok` result with no skip is `ok` with no children;
  - side effects: `commitSideEffects` for the input artifact as the first commit step, only on `ok` (REQ-ENG-005 order, Q-261); a `CONFLICT` from a moved counter is retryable;
  - output trees validated against the target grammar; an invalid output is `error` `SERIALIZE_INVALID` with issue paths (no serialization here, WP-306);
  - metrics `DocumentsTranslated`, `MappingDurationMs`.
- The Q-023 transition in `packages/domain` and `packages/tracking`, with tests.

## Acceptance criteria
- [ ] AC1 An ORDERS D96A document and the section 10 example mapping produce one outbound `document` artifact at stage `translated`, with `mappingVersionId` set, and its tree record in the same `.cdx` object as the input tree (section 18 minimum "outputs", REQ-SCR-010).
- [ ] AC2 A mapping returning two documents creates two outbound artifacts with deterministic ids; a re-run of the job creates no more (REQ-ENG-004).
- [ ] AC3 `ctx.skip('reason')` with zero outputs moves the input from `processing` to `discarded` with the reason recorded; `completeStage` accepts the move and the domain table lists it (section 18 minimum "skip", Q-023).
- [ ] AC4 `ctx.fail('NO_ORDER_QTY', ...)` puts the input in `error` with `MAPPING_FAILED`, `tenantCode: 'NO_ORDER_QTY'`, and no outputs or side effects (section 18 minimum "fail").
- [ ] AC5 A throwing mapping gives `MAPPING_ERROR` with `details { mappingId, versionId, line, column }` pointing at the TypeScript line (REQ-SCR-008, Q-139); an infinite loop gives `MAPPING_TIMEOUT`; a memory bomb gives `MAPPING_MEMORY`; 10,001 outputs give `MAPPING_LIMIT` (REQ-SCR-003, Q-246, Q-247).
- [ ] AC6 Counter numbers and state writes from a successful mapping are committed once; a mapping that fails after `ctx.counters.next` leaves the counter unchanged; a retried document gets the same counter numbers (REQ-SCR-006, REQ-SCR-007).
- [ ] AC6a Two documents that compete for the same counter, with no crash, end with different numbers, and each stored output holds the number its artifact was allocated. A crash after any commit step and a re-run keep the stored number and the allocation the same (Q-261, REQ-ENG-005).
- [ ] AC6b A chunk of 500 documents that each give an output stores 500 trees and 500 outputs in one `.cdx` object; a 501st tree, or a body over 16 MB, is still refused (REQ-BLOB-004, Q-265).
- [ ] AC7 One session is opened per process job and reused for every document of the chunk; it is closed when the job ends, also on failure (REQ-SCR-002).
- [ ] AC8 A store read that hangs makes the document fail with a retryable `INTERNAL` within the host timeout, and the next document of the chunk still runs (Q-248).
- [ ] AC9 No rule for the document gives `NO_TRANSLATION`; the receiving partner of an output defaults to the inbound sender and follows `emit(doc, { toPartner })` when given (REQ-PRT-003).
- [ ] AC10 The same input, snapshot version and clock give byte-identical output records across two runs (REQ-SCR-009).
- [ ] AC11 An output tree that fails the target grammar's validation gives `SERIALIZE_INVALID` with issue paths (section 8 error codes).

## Test plan
- Unit tests in `packages/engine/test/translate/` with the memory adapter set, the QuickJS runtime, compiled sample mappings from `packages/test-fixtures/mappings/` (the section 10 example, WP-527 fixtures) and a hanging tracking reader for AC8.
- Domain and tracking tests for the Q-023 transition.

## Out of scope
- `ctx.chain` and chained translation (WP-305b). Envelope and serialization (WP-306).
- Hook scripts (REQ-SCR-012): CR-030 (`defineHook`, Q-232, Q-255) is proposed. A hook work package follows once it is approved, after the end-to-end path works.
- Per-tenant script limits: the spec gives a tenant maximum (256 MB) but no setting; defaults only.

## Size
About 1,400 lines with tests.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
