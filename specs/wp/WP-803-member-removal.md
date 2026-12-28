# WP-803: Remove a member from a tenant (CR-087, member removal)
Phase: P8 · Packages: packages/db (`members.ts` repository), packages/graphql (`removeMember`, emitted SDL, mock), apps/api (`schema.graphql`), apps/web (users screen) · Depends on: WP-505, WP-512, WP-533
Requirements: REQ-API-013, REQ-API-008, REQ-SEC-008, REQ-WEB-014; section 15 role matrix ("Users, roles, API keys"); CR-087 (`removeMember` only); Q-071; #359 (last-admin rule)

## Goal
An Admin can remove a member. The last admin cannot be removed, the removal is audited, the removed
user's next request to the tenant is refused, and API keys they created stop working at once.

## Inputs
`packages/db/src/repositories/members.ts` (`upsert` with `LAST_ADMIN_MESSAGE`); `api-keys.ts`; the
key verification path (Q-071: a key whose creator is no longer a member fails with UNAUTHENTICATED);
`apps/web/src/components/admin/users-screen.tsx`.

## Deliverables
1. `remove(tenantId, userId)` in the members repository, sharing the last-admin check with `upsert`
   inside one transaction (row lock on the tenant's admin memberships, as `upsert` does).
2. `removeMember(userId)` resolver: admin only, `DeletePayload`, audit with the before image.
3. Console: a remove action with a confirmation naming the user; hidden for the last admin.

## Acceptance criteria
- [ ] AC1 `removeMember` deletes the membership and writes one audit entry with the before image
  (REQ-API-013, REQ-API-008).
- [ ] AC2 Removing the only admin answers a `UserError` with the last-admin message and changes nothing;
  two concurrent removals of the last two admins leave one admin (#359).
- [ ] AC3 After removal, a request by that user scoped to the tenant answers FORBIDDEN, and a request
  with an API key they created answers UNAUTHENTICATED (Q-071).
- [ ] AC4 Non-admins get FORBIDDEN; removing a user who is not a member answers NOT_FOUND.
- [ ] AC5 Console unit test: the remove action is hidden for non-admins and for the last admin
  (REQ-WEB-004).

## Test plan
Repository tests against Postgres (Testcontainers), including the concurrency case; resolver tests;
console unit tests.

## Out of scope
Invitations (WP-804); archive (WP-822).

## Frozen contracts
`apps/api/schema.graphql` through CR-087.

## Size
About 500 to 700 changed lines, not counting the emitted SDL.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
