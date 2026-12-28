# WP-804: Email invitations: store, API and email (CR-089)
Phase: P8 · Packages: packages/db (schema, migration, RLS, `invitations.ts` repository), packages/graphql (invitation resolvers, emitted SDL, mock), apps/api (`schema.graphql`, mailer wiring) · Depends on: WP-505, WP-532, WP-604, WP-604b, WP-803
Requirements: REQ-API-017, REQ-SEC-014, REQ-SEC-013, REQ-SEC-005, REQ-SEC-008; CR-089; Q-965; Q-072; CR-039

## Goal
`inviteUser` invites anyone by email. For an email no verified user has, it stores a hashed,
single-use, 7-day invitation and emails a link through the `Mailer` port. Admins list, resend and
revoke invitations; a signed-in user with the matching verified email accepts one and gets the
membership.

## Inputs
CR-089 as approved; `Mailer` port and SES mailer (`packages/adapters-aws/src/ses-mailer.ts`); the
local mail twin (Mailpit); the verified email rules of WP-532; the members repository of WP-803.

## Deliverables
1. `invitation` table, migration (expand only), RLS, the `invitation_by_token_hash` definer function,
   the partial unique index on pending invitations.
2. Repository: create, list pending, resend (new token, old one void), revoke, accept (in one
   transaction with the membership insert).
3. Resolvers per CR-089, the changed `inviteUser` result, and the console and CLI documents that select
   it updated so the persisted manifests still build.
4. Email: plain text and HTML from a fixed template; the link base URL is a deployment setting.
5. A per-tenant daily email limit (100) using a `sys.invitations` state entry.

## Acceptance criteria
- [ ] AC1 `inviteUser` for an unknown email creates one invitation and sends one email whose link holds
  a 43-character base64url token; the database holds only its hash (REQ-SEC-014, REQ-SEC-005).
- [ ] AC2 `inviteUser` for a verified user's email adds the membership at once, as before (CR-039).
- [ ] AC3 `acceptInvitation` by a user whose verified email matches (case ignored) creates the
  membership with the invited role and marks the invitation accepted; a second accept, a revoked,
  expired (test clock past 7 days) or wrong token, a user without a verified email, and a user with a
  different email all get the same NOT_FOUND answer (REQ-SEC-014).
- [ ] AC4 `invitationPreview` returns the tenant name, role and expiry for a valid token and the same
  NOT_FOUND as AC3 otherwise.
- [ ] AC5 `resendInvitation` voids the old token; `revokeInvitation` voids the invitation; both and
  invite and accept are audited without the token or its hash (REQ-SEC-008).
- [ ] AC6 The 101st invitation email of a tenant in one UTC day is refused with a `UserError` and no
  email is sent.
- [ ] AC7 Tenant A's admin cannot list, resend or revoke tenant B's invitations (cross-tenant test,
  REQ-SEC-001).
- [ ] AC8 Only admins call the admin operations; any signed-in user may call preview and accept.

## Test plan
Repository and RLS tests against Postgres; resolver tests with the memory mailer and test clock; one
integration test through Mailpit on the local stack.

## Out of scope
The console screens (WP-805); refusing users of other tenants' identity providers (added by WP-810,
since providers do not exist yet); scopes on invitations (WP-808).

## Frozen contracts
`packages/db/schema` and `apps/api/schema.graphql` through CR-089.

## Size
About 1,200 to 1,500 changed lines, not counting the emitted SDL and migration snapshot.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
