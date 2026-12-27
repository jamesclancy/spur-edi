# WP-703b: TRADACOMS transmission assembly: header, details and trailer in one transmission
Phase: P7 · Packages: packages/domain (`config/envelope.ts`, `tradacomsProfileSchema`), packages/edi-core (`src/codecs/tradacoms/`, a transmission writer with a grammar per message), packages/engine (`envelope/step.ts`, `envelope/merge.ts`, `envelope/write.ts`, `flush/stage.ts`), packages/grammar-packs (invented header and trailer sample grammars and golden cases) · Depends on: WP-703
Requirements: section 9 "TRADACOMS" (nesting, `MHD` and `MTR`, `END`, documents, counts); section 8 stage 4 (envelope, merge batches, CR-040 caps); REQ-ENG-005, REQ-ENG-015, REQ-ENG-040..047; REQ-ENV-003, REQ-ENV-005; REQ-GRM-006, REQ-GRM-010; Q-741, Q-825, Q-887, Q-895

**Follows the spec owner's answer to Q-895** (2026-12-27): option A. No outbound TRADACOMS partner
goes live before this work package is merged (spec owner, 2026-12-27).

## Goal
An outbound TRADACOMS file leaves Spur as one transmission: `STX`, the header message, the detail
messages, the trailer messages, `END`, as section 9 describes. The outbound documents one translation
of one input document produces form a *file group* (per leg, receiving partner and test flag). Under
merge policy `none` each file group is one transmission. Under `per-run` and `window` file groups join
batches whole, the TRADACOMS merge key leaves out the message type, and the flush writes the files of a
batch in a fixed order into one transmission. Each message is serialized with its own grammar. An
optional profile setting names the header and trailer message types; when it is set, an incomplete
file is refused before any number is taken.

## Inputs
- Q-895 (answered: option A), Q-741, Q-825, Q-887; section 9 "TRADACOMS".
- WP-703's code: `writeTradacoms` in `packages/engine/src/envelope/write.ts`, `mergeKeyOf` and the join
  in `packages/engine/src/envelope/merge.ts`, `#merge`, `#file` and `send` in
  `packages/engine/src/envelope/step.ts`, `writeMerged` and `membersOf` in
  `packages/engine/src/flush/stage.ts`, `tradacomsProfileSchema` in `packages/domain`.
- WP-702's codec (`packages/edi-core/src/codecs/tradacoms/`), and `writeEdifactInterchange` in
  `packages/edi-core/src/codecs/edifact/index.ts` as the pattern for a writer that takes a grammar per
  message.
- Clean room (Q-740): tests and samples use invented message types only, for example `WIDHDR_1`
  (header), `WIDGET_1` (detail) and `WIDTLR_1` and `WIDVAT_1` (trailers). No real TRADACOMS message
  definition is read, written or shipped.

## Deliverables
1. **Profile.** `tradacomsProfileSchema` gains an optional
   `file: { header?: string; trailers?: string[] }` of engine message types (`<TYPE>_<version>`,
   type up to 6 characters, version one digit); `trailers` has no repeats and does not contain
   `header`. Inheritance as for the other fields (REQ-ENV-005): a layer that sets `file` replaces it
   whole.
2. **Writer.** A transmission writer in `packages/edi-core` that takes the envelope segments and a list
   of `{ tree, grammar }` messages, serializes each message with its own grammar, numbers `MHD`
   element 1 1..n across the transmission (batches included), fills each `MTR` count and the `END`
   count (Q-825), and wraps all messages in one empty `BAT..EOB` when asked (Q-887). `writeTradacoms`
   in the engine uses it, and no longer writes with the first member's grammar.
3. **Grouping and order.** One engine helper used by both the envelope step and the flush: it splits
   outbound documents into file groups, checks the roles against the profile's `file` setting, and
   orders a group as header, details in output index order, trailers in the profile's order. Without
   a `file` setting a group keeps output order and has no role checks.
4. **`none`.** `send` writes each TRADACOMS file group as one outbound file with one `STX` element 5
   from `ctl:tradacoms:transmission:<partnerId>` (REQ-ENV-003). The other editypes are unchanged.
5. **Merges.** For `editype` `tradacoms` only, `mergeKeyOf` leaves out the message type. The join adds a
   file group as a unit: a group that does not fit the open batch's remaining `maxDocuments` or
   `maxBytes` closes it and goes to the next generation; a group over either cap on its own fails each
   of its documents with `FILE_TOO_LARGE` (CR-040). Each member's merge record carries the group key,
   the role, the output index and the group's sort key (inbound file `createdAt`, inbound file id,
   input document index). The record shape is engine-owned; the frozen `MergeMember` port does not
   change.
6. **Flush.** For TRADACOMS, `writeMerged` orders members by group sort key, then by role and output
   index, and writes one transmission through the writer of deliverable 2. A record written before
   this work package (no group fields) is a group of its own, ordered by document id after the others.
7. **Refusals.** With a `file` setting, a group with no header (when `header` is set), more than one
   header, or a listed trailer missing or repeated fails every document of the group with
   `SERIALIZE_INVALID`, details naming the message type and the problem, before any counter is called
   and before any member joins a batch. A group whose members select different outbound legs fails
   every document with `CONFIG_INVALID` naming the legs.
8. **Samples.** Invented header, detail and trailer grammars in `packages/grammar-packs` and golden
   cases for a one-file and a two-file transmission.

## Acceptance criteria
- [ ] AC1 Round trip (Q-895, section 9, REQ-GRM-006): on the memory stack, a mapping that returns a
      `WIDHDR_1` header, three `WIDGET_1` details and a `WIDTLR_1` trailer for one input, on a leg with
      merge `none` and a profile with `file: { header: 'WIDHDR_1', trailers: ['WIDTLR_1'] }`, yields
      exactly one outbound file: `STX`, the header, the three details, the trailer, `END`, with
      `MHD` references 1 to 5, correct `MTR` counts and `END` count 5. Parsing that file with the
      inbound path gives five documents with message types `WIDHDR_1`, `WIDGET_1` (three) and
      `WIDTLR_1`, in that order, with no issue, and writing their trees again gives byte-equal output.
- [ ] AC2 Order (Q-895 point 2): the mapping emits the trailer first, then the details, then returns
      the header; the file still carries header, details in output index order, trailer. With two
      trailers listed as `['WIDVAT_1', 'WIDTLR_1']` they come out in that order.
- [ ] AC3 Grammar per message (Q-895 point 3): header, detail and trailer grammars with different
      record definitions (a record only the header grammar defines, a field position only the
      trailer grammar has) are each written with their own grammar; the output matches the golden
      file.
- [ ] AC4 `per-run` (Q-895 point 5): one run with two inputs, each mapped to header, two details and
      trailer, gives one transmission holding two files in source order (inbound document index),
      each header, details, trailer; `MHD` runs 1 to 8; `END` is 8; one `STX` element 5 from the
      counter (REQ-ENV-003). A re-run of the flush writes the same bytes (REQ-ENG-005).
- [ ] AC5 `window`: groups from two runs that fall in one window share one transmission, ordered by
      inbound file `createdAt` and id; the batch's merge key is the same for header, detail and
      trailer documents.
- [ ] AC6 Caps (CR-040): with `maxDocuments` 6, two groups of four documents go into two batches of
      one group each, never 6 and 2; a single group of seven documents fails each of its documents
      with `FILE_TOO_LARGE` and joins no batch.
- [ ] AC7 Incomplete files (Q-895 point 6): with the `file` setting, a group missing its trailer, one
      missing its header, one with two headers and one with a listed trailer twice each fail all
      their documents with `SERIALIZE_INVALID` naming the message type; no counter is called, no
      member joins a batch and no outbound file is stored.
- [ ] AC8 No `file` setting: a group is written in output order as one transmission, with no role
      check.
- [ ] AC9 Legs: a group whose header and details select different outbound legs fails with
      `CONFIG_INVALID` naming both legs.
- [ ] AC10 Unchanged paths: a single-document TRADACOMS file with merge `none` still reaches delivery
      with at most three queue messages (REQ-ENG-015); EDIFACT and X12 merge keys and merged output are
      byte-equal to before (existing golden and merge tests pass unchanged).
- [ ] AC11 Batches (Q-887): with `batches: true`, a two-file transmission carries one empty `BAT`
      after `STX` and one empty `EOB` before `END`, and `MHD` references and the `END` count still
      cover every message.
- [ ] AC12 Profile (REQ-ENV-005, REQ-CON-003): a partner override that sets `file` replaces the
      tenant default's `file`; a `file` with a repeated trailer, a trailer equal to the header or a
      malformed message type is refused, naming the field.
- [ ] AC13 Old records: a TRADACOMS batch member record written without group fields is flushed as a
      group of its own after the grouped members, and the file re-reads cleanly.

## Test plan
- Unit tests in `packages/edi-core` for the transmission writer (grammar per message, numbering,
  counts, batches) and golden cases in `packages/grammar-packs`.
- Unit tests in `packages/engine` for the grouping helper (roles, order, refusals), the merge key, the
  group-as-a-unit join and the flush order.
- Memory-stack end-to-end tests for AC1, AC4 and AC5, each re-parsing the outbound file through the
  inbound path.
- Domain schema tests for AC12. Test names carry the requirement or question id.

## Out of scope
- Option C of Q-895 (a flush-time framing hook that builds a header and trailer for many separately
  mapped inputs); it needs a change request to the frozen SDK.
- `BAT` and `EOB` content and one batch per file (Q-887 stays as decided).
- Any change to the reader, the parse stage or acknowledgements (Q-741 point 5).
- The reconciliation message `RSGRSG` (section 9: the writer does not add it).
- Envelope override hooks for TRADACOMS. Console screens beyond the schema-driven profile form.
- Any frozen contract: `packages/ports/src`, `packages/mapping-sdk/index.d.ts`,
  `packages/db/schema`, `apps/api/schema.graphql`. If one blocks the work, raise a change request and
  stop.

## Size
About 1,000 to 1,400 changed lines with tests and fixtures.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
