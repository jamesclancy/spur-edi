# WP-102: Grammar loader: overlays, compiled structure automaton, cache
Phase: P1 · Packages: packages/grammar, packages/edi-core · Depends on: WP-006, WP-101
Requirements: REQ-GRM-001, REQ-GRM-002, REQ-GRM-003, REQ-GRM-004 (structure issues), REQ-GRM-014 (`EditypeCodec` interface), REQ-GRM-017, REQ-CON-002, REQ-CON-003, REQ-CON-004

## Goal
A grammar reference resolves to one effective grammar: overlays (`extends`) are merged onto their bases by the rules of REQ-GRM-002, and each documentation property remembers which layer it came from (REQ-GRM-017). The effective structure is compiled once into an automaton, cached by checksum, that matches a stream of record ids in linear time and builds the section 9 tree, reporting structure errors with REQ-GRM-004 locations. `packages/edi-core` also gains the `EditypeCodec` interface and a parse and serialize façade, so the codec work packages (WP-104 to WP-109) can run in parallel against one contract.

## Inputs
- Section 9 "Grammar document", REQ-GRM-001 to REQ-GRM-004, REQ-GRM-014, REQ-GRM-017; section 3 (Document, Interchange).
- WP-006 `grammar.v1.json` (frozen), `GrammarDocument` types, `parseGrammar` / `validateGrammar` (Q-018 readings: cross-reference rule on base grammars only).
- WP-101 tree model, `nodePath`.
- `CompiledGrammar` in `packages/ports/src/config.ts` (frozen): grammars arrive in the config snapshot with `editype`, `messageType`, `version`, `checksum` and `body`; there is no `extends_id` there, so refs resolve from `body.extends`.
- Q-003 (decided): `EditypeCodec` lives in `packages/edi-core`, which is not frozen. Q-034 (decided: overlay merge details) and Q-035 (decided: planning choices) apply as written in their conservative readings.

## Deliverables
- `packages/grammar/src/resolve.ts`: `resolveGrammar(ref, source)` where `source` is an injected lookup `(editype, messageType, version?) => GrammarDocument | undefined` (no I/O, REQ-CON-002); a ref without a version picks the highest version the source holds. Merges overlay chains of any depth: `syntax` key by key, `records` replaced by id with documentation-only overlay records merging their documentation onto the base record, `structure` replaced whole (REQ-GRM-002). Per Q-034: nested objects in `syntax` (`separators`, `strictness`, `recordId`, `namespaces`) also merge key by key; `envelope` is replaced whole when the overlay has it; grammar-level documentation properties replace one by one; an overlay record without `fields` keeps the base fields and merges documentation, including documentation on a field id onto that field, while an overlay record with `fields` replaces the base record. Detects cycles and missing bases (`GRAMMAR_INVALID`). The result validates as a base grammar (`validateGrammar`).
- Documentation provenance: the resolved grammar exposes, for every node that carries documentation, the layer (`editype/messageType@version`) each property came from (REQ-GRM-017).
- `packages/grammar/src/compile.ts`: `compileGrammar(resolved)` builds a structure automaton: states per structure position with `min`/`max` counters, group entry on the group's first child (section 9 "The first child of a group identifies the group"), group exit and re-entry, and a record lookup table. `checksumGrammar(resolved)` is a SHA-256 of canonical JSON. A field `format` outside the Q-034 token language (`CCYY`, `YY`, `MM`, `DD`, `HH`, `mm`, `SS` and literal characters) is `GRAMMAR_INVALID` at load.
- `packages/grammar/src/cache.ts`: a bounded LRU cache keyed by checksum so each effective grammar compiles once per process (REQ-GRM-003).
- `packages/edi-core/src/structure/`: `TreeBuilder` that feeds record tokens (record id, fields, line or segment number, byte offset) through the automaton and builds the tree with group nodes per Q-029, reporting `PARSE_STRUCTURE` issues for unknown records (subject to `strictness.unknownRecord`), missing mandatory records or groups, too many repeats and records out of order.
- `packages/edi-core/src/issues.ts`: the issue type every parse and validation step returns, with the REQ-GRM-004 fields (code, severity, record id, node path, field address, segment or line number, byte offset) and a safe message. WP-110 adds the message catalogue and strictness mapping.
- `packages/edi-core/src/codec.ts`: the `EditypeCodec` interface (REQ-GRM-014): at least the editype it serves, tokenize (bytes plus effective grammar to record tokens and, for EDI editypes, interchange and envelope information with document boundaries as byte ranges), write (tree plus grammar to bytes), and an optional envelope scan method that WP-113 implements; a codec registry; and `parseDocument` / `serializeDocument` façades that run codec plus `TreeBuilder` and accept an optional field-validation hook (filled in by WP-110). The interface must not leak any codec-specific type and must be implementable by a non-TypeScript codec behind a thin wrapper (D-01).
- `packages/edi-core/bench/structure.bench.ts`: Vitest bench for matching.

## Acceptance criteria
- [ ] AC1 Overlay merge follows REQ-GRM-002: an overlay changing one syntax key keeps the others; an overlay record replaces the base record with the same id; an overlay `structure` replaces the base structure whole; a documentation-only overlay record keeps the base fields and adds or replaces documentation; an overlay setting only `strictness.codes` keeps the other strictness levels; an overlay `envelope` replaces the base envelope whole (REQ-GRM-002, REQ-GRM-017, Q-034).
- [ ] AC9 A grammar whose `DT` field has `format: CCYYMMDD` compiles; one with `format: YYYY-QQ` fails with `GRAMMAR_INVALID` naming the field (Q-034).
- [ ] AC2 A three-level chain (base, editype overlay, partner overlay) resolves; a cycle and a missing base each fail with `SpurError` `GRAMMAR_INVALID` naming the ref (REQ-GRM-002, REQ-CON-004).
- [ ] AC3 For a partner overlay that adds a note to `BGM/1004`, provenance reports the overlay layer for that note and the base layer for the field's other documentation (REQ-GRM-017).
- [ ] AC4 The effective grammar of every sample in `packages/grammar-packs/samples` compiles; compiling the same effective grammar twice hits the cache (spy counts one compile), and a changed overlay yields a new checksum and a new compile (REQ-GRM-003).
- [ ] AC5 Linear matching: the automaton performs a bounded number of transitions per record (asserted by an instrumented counter on inputs of 1,000, 10,000 and 200,000 order lines), and the bench reports records per second for each size (REQ-GRM-003, section 18 "linear matching benchmark").
- [ ] AC6 `TreeBuilder` builds the expected tree for a valid ORDERS record stream and reports `PARSE_STRUCTURE` issues with record id, node path (for example `SG25[3]/QTY[1]`), segment number and byte offset for: a missing mandatory record, a repeat over `max`, an unknown record under `unknownRecord: error` (error) and `warn` (warning), and a record out of order (REQ-GRM-004).
- [ ] AC7 A fake codec registered for a test editype round-trips a document through `parseDocument` and `serializeDocument`, proving the interface needs nothing outside `edi-core` and `grammar` (REQ-GRM-014).
- [ ] AC8 Neither package imports an I/O module (REQ-CON-002); both meet 90% lines and branches (section 17).

## Test plan
- Unit tests for merge rules, provenance, cycle detection, compile, cache and every structure issue kind, using the WP-006 samples and small inline grammars.
- An instrumented-counter test for linearity (deterministic, not timing based) plus the bench file for numbers.
- Test names carry ids, for example `REQ-GRM-002 overlay structure replaces base structure`.

## Out of scope
- Any concrete codec (WP-104 to WP-109). Field-level validation, messages and strictness of `length`, `mandatory`, `codes` (WP-110).
- Loading grammars from Postgres or the config snapshot (P3 engine and WP-503); this package takes an injected source.
- Grammar-generated TypeScript types (WP-206) and the editor's display of provenance (WP-510).
- Changing `grammar.v1.json` (frozen; raise a change request).

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
