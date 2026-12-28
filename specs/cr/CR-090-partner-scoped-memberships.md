# CR-090: Partner-scoped memberships

Raised by: Planner (P8), from the P8 backlog entry 4 · Date: 2026-12-28 · Status: approved
Frozen contracts: `packages/ports/src/auth.ts` (`Principal.partnerScope`), `packages/ports/src/search.ts` (`ArtifactFilter.partnerIds`, `StatsSpec.partnerIds`), `packages/db/schema` (`membership.scope`) and `apps/api/schema.graphql` (scope types, `Membership.scope`, `setMemberScope`, a `scope` argument on `inviteUser`). `packages/tracking/src/keys.ts`, `packages/grammar/schema` and `packages/mapping-sdk/index.d.ts` do not change.
Blocks: WP-806, WP-807 and WP-808.
Spec refs: REQ-SEC-015 (added by the P8 plan); REQ-SEC-001; REQ-API-003; REQ-API-011; REQ-SRCH-002; section 15 role matrix; Q-071; Q-966; CR-089

## Problem
Four fixed roles apply to the whole tenant. Separate retail and logistics teams, or an outsourced
operator who should see one partner's documents, cannot be modelled: a Viewer sees every partner's
documents. `Principal` carries one tenant-wide `role`, `membership` holds only `role`, and the search
filter takes one optional `partnerId`, so a scope cannot be applied in the query.

## Proposed changes

### 1. `packages/ports/src/auth.ts`
```ts
export interface Principal {
  // ...existing fields
  /**
   * Scoped memberships only (REQ-SEC-015): the partner ids the principal may see and act on, with
   * partner groups already expanded. Absent means the whole tenant. Never empty: a scope that
   * resolves to no partner is refused at sign-in with FORBIDDEN.
   */
  partnerScope?: string[];
}
```

### 2. `packages/ports/src/search.ts`
```ts
export interface ArtifactFilter {
  // ...existing fields
  /** Matches artifacts whose from or to partner is one of these (scope, REQ-SEC-015). At most 500. */
  partnerIds?: string[];
}
export interface StatsSpec {
  // ...existing fields
  /** Counts only artifacts whose from or to partner is one of these. At most 500. */
  partnerIds?: string[];
}
```
The search adapters apply `partnerIds` as a terms filter beside the tenant filter (REQ-SRCH-002), so
paging and counts are already scoped. `partnerId` and `partnerIds` together mean both must hold.

### 3. `packages/db/schema`
`membership` gains `scope jsonb null`: `{ "partnerIds": [uuid], "partnerGroupIds": [uuid] }`. Null is
the whole tenant. A check constraint allows a non-null scope only with role `operator` or `viewer`.

### 4. `apps/api/schema.graphql`
```graphql
type MembershipScope {
  partners: [Partner!]!
  partnerGroups: [PartnerGroup!]!
}
input MembershipScopeInput {
  partnerIds: [ID!]
  partnerGroupIds: [ID!]
}
# Membership gains:  scope: MembershipScope   (null = whole tenant)
extend type Mutation {
  "Admin. Null scope = whole tenant. Refused for Admin and Developer roles."
  setMemberScope(userId: ID!, scope: MembershipScopeInput): MembershipPayload!
}
# inviteUser gains an optional argument:  scope: MembershipScopeInput
```

### 5. Behaviour (REQ-SEC-015 as added by the plan; not frozen)
- The API resolves the scope at authentication, expanding groups, and puts it in the `Principal`.
- `artifacts` and `stats` pass `partnerIds` to the search index. `artifact(id)`, `trace`, `events` and
  the actions (`retryArtifacts`, `reprocessArtifacts`, `resendArtifacts`, `discardArtifacts`) read
  the tracking store and answer NOT_FOUND (single reads) or a per-id `UserError` with code
  `NOT_FOUND` (bulk actions) for an artifact outside the scope, exactly as for another tenant's id.
- A trace shows only nodes in scope; edges to omitted nodes are dropped.
- Config: a scoped principal reads only partners in scope (and their identifiers and envelope
  profiles); every other config, counter, audit and admin field answers FORBIDDEN.
- API keys created by a scoped member carry the member's scope (the key's effective access is never
  more than its creator's, Q-071).

## Options
- **A. Partner scope only, Operator and Viewer only (this CR).**
- **B. Partner and route scope.** Routes do not map cleanly to documents (one file feeds several
  routes' legs), and both dimensions multiply the test matrix.
- **C. Custom roles with capability sets.** A larger change to the `Role` enum and the role matrix.

## Recommendation
Option A (Q-966).

## Frozen contracts
`packages/ports/src/auth.ts`, `packages/ports/src/search.ts`, `packages/db/schema`,
`apps/api/schema.graphql`.

## Compatibility
Additive in every file: optional fields, a nullable column, a new type, mutation and optional argument.
Existing memberships have a null scope and see what they see today.

## Open points for the spec owner
1. **Option A, B or C.** Suggested: A.
2. **Artifacts with no partner** (unknown sender, partner policy `accept`) are out of every scope.
   Suggested: yes.
3. **Scope size.** Suggested: at most 500 partners after expansion; larger scopes are refused with a
   `UserError`.
4. **Group membership changes** take effect on the scoped user's next request (the scope is resolved
   per request, with the same caching as the role).

## Decision
Approved by the spec owner on 2026-12-28: option A, through Q-966 (partners and partner groups, Operator and Viewer only). The open points take the suggested answers above: artifacts with no partner are out of every scope; at most 500 partners after expansion; group changes take effect on the next request.
