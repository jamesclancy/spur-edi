# CR-115: The caller's effective role on `Me`

Raised by: Builder (WP-818), from the Q-1039 decision of 2026-12-30 · Date: 2026-12-30 · Status: approved
Frozen contracts: `apps/api/schema.graphql` (one field on `Me`). `packages/ports/src`, `packages/db/schema`, `packages/tracking/src/keys.ts`, `packages/grammar/schema` and `packages/mapping-sdk/index.d.ts` do not change.
Blocks: WP-818 (MCP write tools, PR #438).
Spec refs: Q-1039 (decided 2026-12-30: option 3, add the role through a CR); Q-071 (an API key's role); Q-070 (`me` before a tenant is chosen); REQ-MCP-007; REQ-SEC-001; REQ-SEC-005; REQ-SEC-015 and CR-090 (scoped memberships); section 15 role matrix; REQ-API-001

## Problem
WP-818 lists the MCP write tools only to callers with the Operator role or above. Its deliverable 1
says to read that from `me`, but `me` cannot answer it for an API key. `Me.memberships` lists the
memberships of the key's creator (`principal.userId`), filtered to the key's tenant. Each one holds
the creator's membership role. A key's own role is the lower of its highest role scope and its
creator's role (Q-071, `effectiveKeyRole` in `apps/api/src/auth.ts`). So a `viewer` key made by an
admin shows `ADMIN` in `me`, and a client that trusts it offers that key actions the API will refuse.
WP-818 AC3 forbids exactly that: a viewer key's tool list must have no write tools.

No field of the schema gives the caller's effective role. The API already knows it: it is
`principal.role`, which the role matrix checks on every request. PR #438 worked around the gap by
sending `retryArtifacts(ids: [])` and reading FORBIDDEN as "below Operator". The spec owner chose a
schema field instead (Q-1039).

## Proposed changes

### 1. `apps/api/schema.graphql`
```graphql
type Me {
  user: User!
  memberships: [Membership!]!
  """
  The caller's effective role in the tenant of this request: the role the API checks it against
  (section 15). For an API key, the key's own role, the lower of its highest role scope and its
  creator's role (Q-071), which can be lower than its creator's role in `memberships`. Null until a
  tenant is chosen (Q-070).
  """
  role: Role
}
```
The field is nullable because `me` resolves before a tenant is chosen (Q-070), when the principal
has no tenant and no role. `Role` is the existing enum (`ADMIN`, `DEVELOPER`, `OPERATOR`, `VIEWER`).

### 2. Not frozen
- **Resolver.** In `packages/graphql/src/schema/admin.ts`, the `Me` object gains `role`, which
  returns `ctx.principal.role` when `ctx.principal.tenantId` is not null, otherwise null. Exposed
  through the existing `RoleEnum`. It reads only the principal of the request, never a source and
  never an argument. `me` keeps `skipTypeScopes: true` and `authenticated: true`, so the field needs
  no tenant role of its own.
- **Semantics by caller.**
  - API key: the key's effective role (Q-071), in the key's tenant. A key never has a null role:
    one with no role scope, or whose creator left the tenant, does not authenticate.
  - Signed-in user (console, CLI with a token, the hosted MCP server's OAuth token): the role of the
    user's membership in the tenant the request names. Null before a tenant is chosen.
  - Scoped membership (CR-090, REQ-SEC-015): the membership's role, unchanged. A scope narrows which
    partners' documents the caller sees and acts on, not the role, so a scoped Operator reads
    `OPERATOR`. The scope itself is `Membership.scope`, which WP-807 adds (Q-1035); `Me.role` does not
    carry it. Clients that offer actions must still expect the API's scope refusals (for example a
    scoped Operator's resend through a chosen channel is FORBIDDEN, Q-1036).
- **Mock world.** `pnpm api:mock` resolves the field from its stub principal as above.
- **Schema change rules (REQ-API-001).** A new field on an output type is not a breaking change for
  `graphql-inspector`, so `apps/api/schema-changes.json` needs no entry. The emitted SDL and the
  committed `apps/api/schema.graphql` must still match (the `test:contract` check). Existing persisted
  manifests (web, CLI, MCP) do not select the field and are unaffected.

## Options
- **A. `Me.role: Role` (this CR).** One additive field; the API states the role it enforces.
- **B. `Membership.effectiveRole`.** Puts a per-request value on a record type that `members` also
  lists for other users, where it would mean nothing.
- **C. No schema change; the zero-id `retryArtifacts` probe (PR #438 as first built).** Works, but
  infers a role from a refusal, sends a mutation document to read state, and needs one probe per
  capability. Rejected by the spec owner (Q-1039).

## Recommendation
Option A.

## Who implements it
WP-818 carries it. Its package list gains `packages/graphql` (the resolver and its test) and
`apps/api` (the emitted `schema.graphql` only). WP-818 then replaces the probe with `me { role }`:
the write tools are listed, and run, only when `role` is `OPERATOR`, `DEVELOPER` or `ADMIN`. The
`McpWriteAccess` operation is removed from the MCP manifest, which then sends `McpMe` instead.

## Tests
- `packages/graphql`: `Me.role` is the principal's role for each of the four roles; null before a
  tenant is chosen; an API key's role is its effective role, not its creator's (a `viewer` key made
  by an admin reads `VIEWER` while `memberships` shows `ADMIN`).
- `apps/api`: through the real authenticator, a `viewer` key, an `operator` key and an admin key each
  read their own role; a signed-in user reads the role of the tenant the request names.
- Contract: the emitted SDL matches `apps/api/schema.graphql`; `graphql-inspector` reports no
  breaking change.
- `apps/mcp` (WP-818): a viewer key lists no write tool and makes no mutation request; an operator
  key lists them; the manifest contract test (AC6) now finds no mutation other than retry,
  reprocess and resend, and no probe.

## Security
The field reveals only the caller's own role in the tenant its own credential is bound to, which
the caller can already learn by trying an action and reading FORBIDDEN. It names no other user, no
other tenant and no key scopes, and takes no argument, so it cannot be pointed at another principal
(REQ-SEC-001). It grants nothing: every field and mutation keeps its own role and scope checks, and a
client that shows actions by `role` is a convenience, not an access control. For an API key it shows
less than `memberships` already does: the key's role, not its creator's.

## Compatibility
Additive: one nullable field. No client changes until it selects the field.

## Open points for the spec owner
1. **Option A, B or C.** Suggested: A (decided in Q-1039).
2. **Carrier.** Suggested: WP-818, with `packages/graphql` and `apps/api` (schema only) added to its
   packages, so the probe never merges.

## Decision
Approved by the spec owner on 2026-12-30, as written: option A, a nullable `role: Role` on `Me`. WP-818 carries it, with `packages/graphql` and `apps/api` (schema only) added to its packages.
