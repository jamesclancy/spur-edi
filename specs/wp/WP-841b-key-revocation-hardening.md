# WP-841b: Key revocation hardening: an explicit tenant filter and the create-during-removal race
Phase: P8 · Packages: packages/db (`api-keys.ts` and `members.ts` repositories), apps/api (`sources/admin.ts`: `removeMember`, `createApiKey`) · Depends on: WP-841
Requirements: REQ-API-013, REQ-API-008, REQ-SEC-001, REQ-SEC-005, REQ-DB-001; section 15 ("tenancy is enforced twice"; role matrix "Users, roles, API keys"); CR-087; Q-071; Q-1023; spec owner decisions of 2026-12-29 (below)

## Goal
No API key outlives its creator's membership, and the query that revokes a removed member's keys does
not depend on row-level security alone. `revokeByCreator` names its tenant explicitly as well as
relying on RLS. A key created while its creator is being removed is either revoked by that removal or
refused when it is created, so it never stays live.

## Decision
Decided by the spec owner on 2026-12-29, from the review of #431 (WP-841): **build the
review's hardening follow-ups now, as one work package**. They are recommendation 1 (an explicit
tenant filter on `revokeByCreator`) and recommendation 2 (the race between `createApiKey` and
`removeMember`).

The same day the spec owner decided that **no backfill is needed**. Recommendation 3 proposed a
one-off migration to revoke the keys of members removed before WP-841. Spur is not in production yet,
so no such keys exist in any deployment to clean up. Every removal from now on goes through WP-841's
revocation. No backfill migration is part of this package or planned elsewhere.

## Inputs
- WP-841 as merged (#431): `revokeByCreator(tx, createdBy, at)` in
  `packages/db/src/repositories/api-keys.ts`, one `UPDATE ... WHERE created_by = $1 AND revoked_at IS
  NULL RETURNING`, with no `tenant_id` predicate (RLS alone keeps it to one tenant). `removeMember` in
  `apps/api/src/sources/admin.ts` calls it after `members.remove` in one `withTenant` transaction and
  records one `revokeApiKey` audit entry per key (`apiKeyRevokedAudit`, never the hash).
- `members.remove(tx, tenantId, userId)` in `packages/db/src/repositories/members.ts`: takes the
  admin lock (`lockAdmins`), then `SELECT ... FOR UPDATE` on the member's row, then deletes it. It
  already filters by `tenant_id` explicitly.
- `createApiKey` in `apps/api/src/sources/admin.ts`: generates the id and secret, inserts the row and
  the `createApiKey` audit entry in one `withTenant` transaction. It reads no membership: the
  resolver (`packages/graphql/src/schema/admin.ts`) checks scopes against `ctx.principal.role`, which
  was resolved when the request began. A user session and an API key principal can both call it.
- `apps/api/src/auth.ts` `fromApiKey`: refuses a key with `revokedAt` set before any hash (R-05), then
  refuses a key whose creator has no membership in the key's tenant (Q-071).
- Row-level security (`packages/db/migrations/0001_rls_roles_grants.sql`): `api_key` and
  `membership` have ENABLE and FORCE; `spur_app` is NOBYPASSRLS and not the owner.

## Deliverables
1. **Explicit tenant filter.** `revokeByCreator(tx, tenantId, createdBy, at)`: the UPDATE also
   requires `eq(apiKey.tenantId, tenantId)`, besides RLS (section 15, "tenancy is enforced twice").
   The new parameter takes the position it has in `members.remove(tx, tenantId, userId)`. A malformed
   tenant id or user id revokes nothing and returns `[]`. `removeMember` passes `tenant()`. Update the
   repository's doc comment, the two test doubles that implement the interface
   (`apps/api/test/sources.test.ts`, `apps/api/test/revoke-keys-on-removal.int.test.ts`) and the
   existing db test. No other API key query selects by user id (`list`, `get` and `revoke` select by
   key id or the whole tenant), so nothing else changes there.
2. **The race.** `members.lockMember(tx, tenantId, userId): Promise<MemberRow | null>` reads the
   member's row with an explicit `tenant_id` filter and `FOR SHARE`. A malformed id returns null.
   `createApiKey` calls it **first**, before it generates the id or secret, with `tenant()` and
   `createdById`. When it returns null, `createApiKey` throws `forbidden(...)` (GraphQL `FORBIDDEN`;
   Q-1023) and writes no key and no audit entry. Effect, under READ COMMITTED:
   - if the create locks first, the removal's `SELECT ... FOR UPDATE` on the same row waits until the
     create commits. The removal's revoking UPDATE then runs with a new snapshot, so it revokes the new
     key and audits it;
   - if the removal locks first, the create's `FOR SHARE` waits until the removal commits, then finds
     the row gone, and the create is refused.
   The create takes only this one row lock, so it cannot deadlock with the admin lock that removals
   and role changes take. Add a short comment at the call naming WP-841b and the two orders.
3. WP-841 deliverable 1 is amended to the new `revokeByCreator` signature. WP-841's acceptance
   criteria stay as they are and must still pass.

## Acceptance criteria
- [ ] AC1 Explicit tenant filter with RLS bypassed: user U has live keys in tenants A and B.
  `revokeByCreator(tx, A, U, at)` runs on a connection that bypasses row-level security (the test
  server's `postgres` superuser, with `app.tenant_id` set to A). The test first shows the session
  really sees both tenants' keys, then asserts that only A's keys are revoked and B's key is
  unchanged. Removing the `tenant_id` predicate makes this test fail (section 15, REQ-SEC-001).
- [ ] AC2 `revokeByCreator` with a malformed tenant id or user id returns `[]` and changes nothing.
  Under RLS as `spur_app`, with `app.tenant_id` set to A, a call that names B as the tenant revokes
  nothing in either tenant (REQ-SEC-001, REQ-DB-001).
- [ ] AC3 Race, the removal locks first (Postgres, two connections): a removal of member M (an
  admin, so another admin exists) has run `members.remove` and `revokeByCreator`, and is held before
  commit by a gate in an injected repository or audit recorder. M's `createApiKey` then starts on
  another connection. Before opening the gate, the test sees it wait on a lock
  (`pg_stat_activity.wait_event_type = 'Lock'` for its backend). After the removal commits, the
  create answers `FORBIDDEN`, no new `api_key` row and no `createApiKey` entry exist, and no raw key
  was generated (REQ-API-013, REQ-SEC-005).
- [ ] AC4 Race, the create locks first: M's `createApiKey` has locked M's membership and inserted its
  key, and is held before commit. The removal of M starts on another connection and is seen waiting
  on a lock. After the create commits, the removal completes: the new key has `revoked_at` equal to
  the removal time and its own `revokeApiKey` entry, and a request with the returned secret answers
  UNAUTHENTICATED through the real key check in `auth.ts`. After M is invited back (made a member
  again), that key still answers UNAUTHENTICATED (REQ-API-013, REQ-API-008, REQ-SEC-005).
- [ ] AC5 Removing the `FOR SHARE` read from `createApiKey` makes AC3 or AC4 fail. Both breaks are
  tried and the PR reports which test failed.
- [ ] AC6 `createApiKey` for a current member works as before, through a user session and through an
  API key principal: one key, one `createApiKey` entry, and the secret authenticates. A member of
  tenant B only, with a request scoped to tenant A, gets no key in A. The existing WP-505, WP-803 and
  WP-841 tests pass, with only the `revokeByCreator` signature changed in the test doubles.
- [ ] AC7 No key material in logs: in AC3 the refused call's response and the captured logs hold no
  `spur_` key and no hash. The audit entries written in AC4 hold no `key_hash` value, no `key_hash` text
  and no `keyHash` text (REQ-SEC-003, REQ-SEC-005).

## Test plan
- `packages/db/test/admin-repos.test.ts`: unit SQL tests that the UPDATE has a `tenant_id` predicate
  and that `lockMember` uses `FOR SHARE` with a `tenant_id` predicate, plus the malformed-id cases of
  AC2.
- A packages/db int test (Testcontainers) for AC1 and the RLS half of AC2. The superuser credentials
  come from the global setup (`inject('pg').superuserPassword`, as `freshDatabase` uses them).
- `apps/api/test/key-create-race.int.test.ts` (or an extension of
  `revoke-keys-on-removal.int.test.ts`) for AC3, AC4, AC6 and AC7, through the real sources and
  `auth.ts`. Use explicit gates and lock-wait polling, never sleeps, so the order is deterministic.
- Each test names its AC and requirement ids.

## Out of scope
- Any backfill or data migration for keys of members removed before WP-841 (spec owner, 2026-12-29:
  there is no production data yet).
- Adding an explicit `tenant_id` filter to `list`, `get` and `revoke`, which select by key id or the
  whole tenant.
- Comparing requested scopes with a role that changed during the request (Q-071's effective role caps
  the key whenever it is used).
- A mock source change: the race exists only in Postgres.
- A cap on keys per tenant, and revoking keys when a role is lowered (P8 backlog follow-ups and
  WP-841's out of scope).

## Frozen contracts
None. No migration, so `packages/db/schema` and `packages/db/migrations` are untouched.
`removeMember` and `createApiKey` keep their CR-087 and WP-505 GraphQL signatures; `schema.graphql`
is unchanged. `revokeByCreator` and `lockMember` are repository functions, not frozen contracts.

## Size
About 250 to 400 changed lines, mostly tests (about 40 in the repositories and `admin.ts`).

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
