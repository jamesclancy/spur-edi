# WP-838b: Placeholder secrets in sync translate and dry run
Phase: P8 · Packages: apps/api (sync translate and dry-run wiring), packages/engine only if a seam is needed · Depends on: none
Requirements: REQ-CH-004, REQ-API-015, REQ-CON-008; Q-291; Q-963; P8 backlog "Placeholder envelope passwords in sync and dry-run outputs"

## Goal
This package resolves P8-F01 from PR #33's review (`docs/security/p8-review.md` on the WP-838 branch).
`POST /sync/{tenant}/translate` (WP-821) and the route dry run (`dryRunRoute`, WP-504c) build their
outputs with the real SecretStore, so an EDIFACT envelope profile's recipient reference (UNB S005) and
application password (UNG 0058) come back in the answer to an Operator (sync) or a Developer (dry
run), with no audit row. The spec owner rated the finding high on 2026-12-31: it must be fixed before
WP-838 merges. When this is done, both paths run the envelope step over a placeholder SecretStore that
answers one fixed, clearly fake value for every reference, so no stored secret can reach an answer, and
the answer's `placeholders: true` stays truthful.

## Inputs
`apps/api/src/sync.ts` and its wiring in `apps/api/src/wiring.ts`; `apps/api/src/sources/dry-run.ts` and
`apps/api/src/sources/index.ts`; `packages/engine/src/envelope/passwords.ts` (reads the `password`
field of each referenced secret); Q-291 (dry-run outputs carry placeholders); Q-963.

## Deliverables
1. `apps/api/src/placeholder-secrets.ts`: a read-only SecretStore whose `get` answers the fixed value
   `PLACEHOLDER` for any reference, and whose `put` and `delete` refuse.
2. `createSyncHandler` and `routeDryRun` use it for the scratch stores; their deps no longer take a
   SecretStore, and the wiring passes none.
3. The sync log line names the principal kind (`user` or `api-key`), never the principal's id.
4. Every other read-only or preview path that could run the envelope step is checked and listed in
   the PR (sync validate, the mapping test bench, the MCP tools).

## Acceptance criteria
- [ ] AC1 A sync translate on a route whose EDIFACT envelope profile names a recipient reference and an
  application password answers with `PLACEHOLDER` in UNB S005 and UNG 0058, never the stored values,
  and `placeholders: true` (REQ-CH-004, REQ-API-015).
- [ ] AC2 A route dry run on the same route gives the same: the placeholder, never a stored value
  (REQ-CH-004, Q-291).
- [ ] AC3 The tests of AC1 and AC2 fail if the real SecretStore is wired back in (shown by probing).
- [ ] AC4 The placeholder store refuses `put` and `delete`, and `get` answers the placeholder for any
  reference.
- [ ] AC5 The sync log line carries the principal kind and still no body or output (REQ-CON-008).

## Test plan
Unit tests in `apps/api/test/sync.test.ts` and `apps/api/test/dry-run.test.ts` over memory stores with
an EDIFACT-out route and an envelope profile with both password references, and a unit test of the
placeholder store.

## Out of scope
Audit rows for sync calls; the real outbound path (it must keep the real passwords); frozen contracts.

## Frozen contracts
None.

## Size
About 40 to 200 changed lines.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
