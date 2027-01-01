# WP-922b: The WP-922 AC5 drop property always reaches a mapped field in a loop, a variable and a combine
Phase: P9 · Packages: packages/mapping-graph (test/property.test.ts only) · Depends on: WP-922
Requirements: REQ-WEB-024; WP-922 AC5; section 17 property layer

## Goal
WP-922's AC5 property checks, after its cases, that at least one case dropped on a field inside a
loop, one dropped a variable and one combined. Its generator chose the target at random from every
mapped field of a generated script, and most scripts have no loop, so at the shared shard's 60 cases
some seeds reached no loop field and the guard failed at random (main run 53050515356, after #49).
When this is done every seed reaches every kind, without raising the case count or dropping a guard.

## Deliverables
1. The generated cases choose the side (`map`'s body or the loop) themselves, and every generated
   script ends with the menu's loop, so each side always has a mapped field. A variable is dropped
   only on a target where it is visible, and the loop side always has one.
2. One fixed example case (a variable combined into a field of the loop) runs first on every seed.
3. A test samples the generator at the shard's case count for 200 seeds and checks that every seed
   reaches a loop field, a variable and a combine.

## Acceptance criteria
- [ ] AC1 The 200-seed test fails on the old generator (9 of 200 seeds missed a kind) and passes now.
- [ ] AC2 The AC5 property passes at the shard count and at 1,000 cases; its guards are unchanged.

## Out of scope
Any change to `packages/mapping-graph/src`.

## Frozen contracts
None.

## New dependencies
None.
