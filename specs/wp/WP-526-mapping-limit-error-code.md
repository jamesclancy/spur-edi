# WP-526: `MAPPING_LIMIT` error code (CR-026)
Phase: P2 · Packages: packages/ports (`src/script-runtime.ts` per CR-026), packages/domain (error catalogue and its test) · Depends on: WP-003, WP-004
Requirements: REQ-SCR-003 (as amended by Q-228), section 8 error catalogue; CR-026 (approved); Q-228 (decided)

## Goal
The sandbox can report a non-resource limit breach with its own code. CR-026 adds `MAPPING_LIMIT` to the `ScriptOutcome` error-code union and to the domain error catalogue, so WP-202 can return it for output-document count, chain depth and state writes.

## Inputs
- CR-026 (approved): the exact union and the catalogue entry.
- Section 8 and REQ-SCR-003, already amended by the P2 plan.

## Deliverables
- `packages/ports/src/script-runtime.ts`: add `'MAPPING_LIMIT'` to the union. This is the only frozen-contract change, and CR-026 allows it. Update the ports API report if one is committed.
- `packages/domain/src/errors.ts`: the `MAPPING_LIMIT` entry next to the other `MAPPING_*` codes, with severity `error`, `retryable: false`, and help text naming the three limits. It carries the same `details` as the other `MAPPING_*` codes. Add it to the code list in `packages/domain/test/errors.test.ts`.
- Fix any exhaustive `switch` over the union that stops compiling.

## Acceptance criteria
- [ ] AC1 The `ScriptOutcome` error code accepts `MAPPING_LIMIT`, shown by a type test, and the rest of the union is unchanged (CR-026).
- [ ] AC2 The catalogue has `MAPPING_LIMIT` with severity `error`, `retryable: false` and help text. The catalogue test lists it (section 8, Q-228).
- [ ] AC3 `pnpm verify` is green, with no other change to `packages/ports/src`.

## Out of scope
- Raising the code anywhere (WP-202).
- Any other port change. If one is needed, write a CR and stop.

## Size
About 20 to 60 changed lines.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
