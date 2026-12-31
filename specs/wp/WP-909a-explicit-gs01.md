# WP-909a: X12 profiles set GS01 for transaction sets Spur cannot derive
Phase: P9 · Packages: packages/domain (X12 envelope settings schema and the GS01 resolution), packages/engine (envelope step, merge flush), docs/guide (envelopes.md), tools/docs-site (the envelope example test), generated envelope reference · Depends on: WP-906
Requirements: REQ-ENV-001, REQ-ENV-005, REQ-ACK-001, REQ-ACK-003; Q-274 point 3; Q-335; Q-1181 (spec owner, 2026-12-31: "add outbound X12 now"); Q-1193

## Goal
The starter kit (WP-909) ships an invented X12 transaction set, `ZZ1`. Spur derives GS01 for 850, 810,
856, 997 and 999 only, and the profile's `functionalIds` map takes only three-digit set ids, so an
outbound ZZ1 file has no GS01 and the envelope stage refuses it with `CONFIG_INVALID`. On 2026-12-31
the spec owner answered Q-1181 "add outbound X12 now": an X12 envelope profile can set GS01 for a
transaction set Spur cannot derive, so the kit can include an outbound X12 route. When this is done a
profile's `functionalIds` takes any transaction set id the grammar format allows (three upper-case
letters or digits, as `syntax.transactionSetId`), an outbound ZZ1 envelope gets the configured GS01,
and one resolution function decides GS01 for the envelope step, the merge flush and the guide's
example.

## Inputs
`packages/domain/src/config/envelope.ts` (`functionalIds`, `X12_FUNCTIONAL_IDS`, `resolveEnvelopeSettings`);
`packages/engine/src/envelope/write.ts` (`functionalId`); `packages/engine/src/flush/stage.ts` (groups
by GS01); `packages/engine/src/acks/` (997 and 999: AK1 copies the inbound GS01, outbound matching uses
GS06); `packages/ui/src/json-schema.ts` (the profile form renders records); Q-335 (decided 2026-12-24).

## Deliverables
1. Domain: `functionalIds` keys match `^[A-Z0-9]{3}$` (the grammar's `transactionSetId` pattern) and
   values match `^[A-Z0-9]{2}$`. Keys 850, 810, 856, 997 and 999 stay refused (Q-335 point 2). The value
   `FA` is refused: it marks a functional acknowledgement group, which Spur never acknowledges
   (SPEC-Q-1193). A new export `x12FunctionalId(set, functionalIds)` returns the profile's entry, then
   the derived id, else `undefined`.
2. Engine: `functionalId` uses `x12FunctionalId`; with neither an entry nor a derived id it throws the
   existing `CONFIG_INVALID` with the same message and details. The merge flush keeps grouping by it.
3. Guide: `docs/guide/envelopes.md` sets GS01 of the demo set through `functionalIds` in the example's
   tenant layer and explains the field; the docs-site example test resolves GS01 with
   `x12FunctionalId` instead of a run value. No WP, Q or CR ids in the published text.
4. The generated envelope reference is regenerated from the new descriptions, and the WP-902
   validation hash of `envelope:x12` is updated with a note, since validation changes on purpose.
5. Spec: section 18 P9 table row; WP-909 depends on WP-909a; Q-1193.

## Acceptance criteria
- [ ] AC1 Domain: `functionalIds` `{ "ZZ1": "ZZ", "855": "P1" }` parses, complete and as a layer; a key that
  is not three upper-case letters or digits, a value that is not two upper-case letters or digits, the
  value `FA`, and the keys 850, 810, 856, 997 and 999 are refused (REQ-ENV-001, Q-1181, Q-1193).
- [ ] AC2 Domain: a higher layer's `functionalIds` replaces a lower layer's whole; a layer without it
  inherits it (REQ-ENV-005, Q-335 point 4).
- [ ] AC3 Domain: `x12FunctionalId` returns the entry for a set in the map, the derived id for 850, 810,
  856, 997 and 999, and `undefined` otherwise (REQ-ENV-001).
- [ ] AC4 Engine: an outbound ZZ1 document with `functionalIds: { "ZZ1": "ZZ" }` is enveloped with GS01
  `ZZ`; a merged file of ZZ1 and 850 documents has a `ZZ` and a `PO` group (REQ-ENV-001, Q-1181).
- [ ] AC5 Engine: without the entry an outbound ZZ1 document is still `CONFIG_INVALID`, "No functional id
  (GS01) is known for the transaction set", with `details.transactionSet` `ZZ1`, and no counter moves.
- [ ] AC6 Acknowledgements: a 997 whose AK1 names GS01 `ZZ` and the GS06 of an outbound ZZ1 file sets that
  file to accepted (REQ-ACK-003).
- [ ] AC7 Existing derivable sets are unchanged: golden files unchanged, the existing 850 and 855 tests pass.
- [ ] AC8 The console's X12 profile form shows `functionalIds` with its description, and the guide
  example's interchange equals the writer's output with GS01 from `functionalIds`.

## Test plan
Domain unit tests (AC1 to AC3) in `packages/domain/test/envelope.test.ts`; the X12 form schema in
`packages/form-schemas/test/form-schemas.test.ts` (AC8); engine tests in
`packages/engine/test/envelope/envelope.test.ts`, `packages/engine/test/merge/merge.test.ts` and
`packages/engine/test/acks/match.test.ts` (AC4 to AC6); the existing goldens (AC7); the
`packages/ui` json-schema test and `tools/docs-site/test/envelopes.test.ts` (AC8).

## Out of scope
The starter kit itself (WP-909); changing a derived GS01; any frozen contract.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
