# WP-841: Revoke a removed member's API keys
Phase: P8 · Packages: packages/db (`api-keys.ts` repository), packages/graphql (audit entries), apps/api (`removeMember` source), apps/web (users screen) · Depends on: WP-803
Requirements: REQ-API-013, REQ-API-008, REQ-SEC-005, REQ-WEB-014; section 15 role matrix ("Users, roles, API keys"); CR-087; Q-071; spec owner decision of 2026-12-29 (below)

## Goal
When an Admin removes a member, every API key that person created in that tenant is revoked in the
same transaction as the removal, so inviting the person back never brings their old keys back to life.
The console says so before the removal, and its confirmation dialogs always name the member.

## Decision
Decided by the spec owner on 2026-12-29, from the review of #415 (WP-803): **revoke keys at
removal**. WP-803 made a removed member's keys fail only because Q-071 refuses a key whose creator is
no longer a member; the keys stayed unrevoked, so re-adding the person made all of them work again,
possibly with admin scope. REQ-API-013, CR-087 and Q-071 only say the keys "stop working", so WP-803
met the spec; this package closes the gap. The Q-071 creator check in key verification stays as a
second line of defence.

## Inputs
- WP-803 as merged: `removeMember` in `apps/api/src/sources/admin.ts` (one `withTenant` transaction:
  `members.remove`, then the `removeMember` audit entry); `memberRemovedAudit` in
  `packages/graphql/src/admin-helpers.ts`.
- `packages/db/src/repositories/api-keys.ts` (`revoke` sets `revoked_at` once) and the manual
  revocation path: `revokeApiKey` writes one `revokeApiKey` audit entry per key, entity type
  `api_key`, with before and after images from `apiKeyRevokedAudit` (name, scopes, `revokedAt`, never
  the hash).
- `apps/api/src/auth.ts`: a key with `revokedAt` set is refused before any hash (R-05).
- `apps/web/src/components/admin/users-screen.tsx`: `whoOf`, `ConfirmRole`, `ConfirmRemove`.

## Audit convention
Key revocation is audited today as one `revokeApiKey` entry per key, so removal follows it: one
`removeMember` entry (as WP-803 writes it) plus one `revokeApiKey` entry per key the removal revoked,
built with `apiKeyRevokedAudit`, all in the removal's transaction and all with the removing Admin as
actor. Keys already revoked before the removal get no entry and keep their `revokedAt`. Searching the
audit log by `entityType: api_key` or by key id then finds these revocations beside manual ones.

This amends WP-803 AC1, which now reads: `removeMember` deletes the membership and writes one
`removeMember` audit entry with the before image, plus one `revokeApiKey` entry, with before and after
images, for each of the member's keys in the tenant that it revoked (REQ-API-013, REQ-API-008).

## Deliverables
1. `revokeByCreator(tx, createdBy, at)` in the API key repository: sets `revoked_at` on the
   transaction tenant's keys created by that user that are not yet revoked, and returns each key's row
   before and after (no hash). It runs under `withTenant`, so RLS keeps it to one tenant.
   Amended by WP-841b: the signature is `revokeByCreator(tx, tenantId, createdBy, at)`, and the
   UPDATE also names `tenant_id` explicitly besides RLS (section 15, "tenancy is enforced twice").
2. `removeMember` in `apps/api/src/sources/admin.ts`: after `members.remove` succeeds, revoke the
   member's keys with the clock port's time and record one `revokeApiKey` entry per revoked key, in
   the same transaction; a last-admin refusal or a not-found answer revokes nothing.
3. The mock source (`packages/graphql/src/sources/mock.ts`) does the same, so console and harness
   tests see revoked keys after a removal.
4. Console: the remove confirmation says the member's API keys in this tenant are revoked (not only
   that they "stop working"); `whoOf` uses `name || email`, so a member with an empty name is named by
   email in both the remove and the role-change dialog.

## Acceptance criteria
- [ ] AC1 Removing a member who created three keys in the tenant (one already revoked) sets
  `revokedAt` on the two live keys to the removal time, leaves the third key's `revokedAt` unchanged,
  and writes one `removeMember` entry and two `revokeApiKey` entries (amended WP-803 AC1;
  REQ-API-013, REQ-API-008).
- [ ] AC2 Re-adding the removed user to the tenant, with any role, leaves their old keys revoked: a
  request with one answers UNAUTHENTICATED; a key they create after re-adding works (REQ-SEC-005).
- [ ] AC3 Atomicity: when the key revocation or its audit fails (a repository that throws, in a
  Postgres test), the removal rolls back: the membership is still there, no key is revoked and no audit
  entry is written. A last-admin refusal revokes no key.
- [ ] AC4 Cross-tenant: a user who is a member of tenants A and B with keys in both is removed from A;
  only A's keys are revoked, and B's keys still authenticate (REQ-SEC-001).
- [ ] AC5 Keys other members created in the tenant are untouched, whoever created them.
- [ ] AC6 Console unit test: the remove confirmation says the member's API keys are revoked
  (REQ-WEB-014).
- [ ] AC7 Console unit test: for a member whose name is the empty string, the remove and the
  role-change dialogs name the member by email in their title and description; a member with a name
  is still named by name.

## Test plan
Repository and source tests against Postgres (Testcontainers) for AC1 to AC5, including the
two-tenant case and a failure injected after `members.remove`; an API harness test for AC2 through the
real key verification path; console unit tests for AC6 and AC7.

## Out of scope
A cap on keys per tenant (P8 backlog follow-ups); revoking keys when a member's role is lowered (the
Q-071 effective-role rule already applies); an exact last-admin check in the console (P8 backlog
follow-ups); invitations (WP-804).

## Frozen contracts
None. `revoked_at` exists on `api_key`, and `removeMember` keeps its CR-087 signature.

## Size
About 300 to 500 changed lines.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
