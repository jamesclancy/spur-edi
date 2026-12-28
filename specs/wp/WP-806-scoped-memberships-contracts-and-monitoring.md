# WP-806: Partner-scoped memberships: contracts, authentication and monitoring paths (CR-090)
Phase: P8 · Packages: packages/ports (`auth.ts`, `search.ts`), packages/db (schema, migration, members repository), packages/search (query builder, memory and OpenSearch adapters), packages/graphql (auth, monitoring resolvers and actions), apps/api (`schema.graphql` types only) · Depends on: WP-501, WP-504, WP-504b, WP-011, WP-505, WP-604
Requirements: REQ-SEC-015, REQ-SEC-001, REQ-API-003, REQ-API-011, REQ-SRCH-002; section 15 role matrix and its scoped-membership note; CR-090; Q-966; P8 backlog entry 4

## Goal
A membership can carry a partner scope. The API resolves it into `Principal.partnerScope` at
authentication, and every monitoring read and action (`artifacts`, `stats`, `artifact`, `trace`,
`events`, `runs` counts where they name artifacts, retry, reprocess, resend, discard) is limited to
artifacts whose sender or receiver is in scope, applied in the query. Out-of-scope ids answer exactly
as another tenant's ids do. This package is security-critical: a mistake leaks one partner's documents
to another partner's operator.

## Inputs
CR-090 as approved; the auth path in `packages/graphql` (`builder.ts` `Principal`) and
`apps/api/src/auth.ts`; the search query builder (REQ-SRCH-002); monitoring resolvers and actions
(WP-504, WP-504b); the cross-tenant test pattern of REQ-SEC-001.

## Deliverables
1. Port changes per CR-090; `membership.scope` column and check constraint (migration, expand only).
2. Scope resolution at authentication (groups expanded, at most 500 partners, a scope resolving to no
   partner refused with FORBIDDEN), cached like the role.
3. `partnerIds` in the search query builder and both adapters, for queries and stats.
4. Tracking-store reads and actions check the artifact's partners against the scope before returning
   or acting; trace omits out-of-scope nodes and their edges.
5. A shared helper used by every path, so no resolver tests scope on its own.

## Acceptance criteria
- [ ] AC1 For a viewer scoped to partner P, `artifacts` and `stats` return only artifacts from or to P,
  with totals and page cursors computed on the scoped set (REQ-SEC-015, REQ-SRCH-002).
- [ ] AC2 `artifact(id)`, `trace(artifactId)` and `events` for an artifact outside the scope answer
  exactly what another tenant's id answers (same error code and message); a trace from an in-scope root
  omits out-of-scope nodes.
- [ ] AC3 Bulk actions by a scoped operator answer a per-id `UserError` with code `NOT_FOUND` for
  out-of-scope ids and act only on in-scope ones (REQ-API-004).
- [ ] AC4 Artifacts with no known partner are out of every scope (Q-966).
- [ ] AC5 Unscoped memberships see exactly what they saw before (regression run of the existing
  monitoring tests unchanged).
- [ ] AC6 A scope on an Admin or Developer membership is refused by the database check constraint.
- [ ] AC7 A cross-scope test file runs every monitoring query and action as a scoped principal against
  data of an out-of-scope partner and asserts nothing leaks, mirroring the cross-tenant suite.
- [ ] AC8 Adding a partner to a scoped group takes effect on the member's next request.

## Test plan
Search adapter tests (memory and OpenSearch container); resolver tests through the API harness with
seeded artifacts for two partners; the cross-scope suite.

## Out of scope
Config paths, `setMemberScope` and API keys of scoped members (WP-807); console (WP-808).

## Frozen contracts
`packages/ports/src/auth.ts`, `packages/ports/src/search.ts`, `packages/db/schema` and
`apps/api/schema.graphql` through CR-090.

## Size
About 1,300 to 1,500 changed lines, not counting the emitted SDL.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
