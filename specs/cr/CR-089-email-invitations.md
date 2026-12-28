# CR-089: Email invitations for people who have never signed in

Raised by: Planner (P8), from the P8 backlog entry 4 · Date: 2026-12-28 · Status: approved
Frozen contracts: `packages/db/schema` (a new `invitation` table) and `apps/api/schema.graphql` (invitation type, two queries, three mutations, a changed `inviteUser` result). `packages/ports/src` does not change: the `Mailer` port and the SES mailer already exist. `packages/tracking/src/keys.ts`, `packages/grammar/schema` and `packages/mapping-sdk/index.d.ts` do not change.
Blocks: WP-804 (API, store, email) and WP-805 (console).
Spec refs: REQ-API-017 and REQ-SEC-014 (added by the P8 plan); REQ-SEC-013 and CR-039 (`inviteUser` matches verified emails); REQ-SEC-005 (random secrets shown once, stored hashed); REQ-SEC-008; Q-072; Q-965; CR-090 (scopes on invitations); CR-091 (tenant identity providers)

## Problem
`inviteUser` only works for "people who have signed in once; no email is sent" (Q-072). A new admin
must ask every colleague to sign in first, then find them in a list. There is nowhere to keep a
pending invitation: `membership` needs an `app_user` row, which exists only after a sign-in.

## Proposed changes

### 1. `packages/db/schema`
```ts
export const invitation = pgTable('invitation', {
  id: uuid('id').primaryKey(),
  tenantId: tenantRef(),
  /** Lower-cased email the invitation was sent to. */
  email: text('email').notNull(),
  role: text('role').notNull(),            // membership_role_check values
  /** CR-090 scope, copied to the membership on accept; null = whole tenant. */
  scope: jsonb('scope'),
  /** Salted SHA-256 of the 32-byte token; the token itself is never stored. */
  tokenHash: text('token_hash').notNull().unique('invitation_token_hash_key'),
  invitedBy: uuid('invited_by').notNull(),
  createdAt: timestamptz('created_at').notNull(),
  expiresAt: timestamptz('expires_at').notNull(),
  acceptedAt: timestamptz('accepted_at'),
  acceptedBy: uuid('accepted_by'),
  revokedAt: timestamptz('revoked_at'),
});
```
RLS by tenant like every tenant table. Accepting looks an invitation up by token hash before a tenant
is chosen, so the migration adds one `SECURITY DEFINER` function, `invitation_by_token_hash(text)`,
that returns at most one row and nothing else, in the same way `app_user` is reached only through
controlled lookups (section 7). At most one pending invitation per tenant and email (a partial unique
index on `(tenant_id, email) where accepted_at is null and revoked_at is null`).

### 2. `apps/api/schema.graphql`
```graphql
type Invitation {
  id: ID!
  email: String!
  role: Role!
  scope: MembershipScope        # CR-090; omitted if CR-090 is rejected
  invitedBy: User
  createdAt: DateTime!
  expiresAt: DateTime!
}

type InvitationPayload {
  invitation: Invitation
  membership: Membership
  errors: [UserError!]!
}

type InvitationPreview {
  tenantName: String!
  role: Role!
  expiresAt: DateTime!
}

extend type Query {
  "Admin. Pending invitations of the tenant."
  invitations: [Invitation!]!
  "Any signed-in user. Same NOT_FOUND for a wrong, used, revoked or expired token."
  invitationPreview(token: String!): InvitationPreview
}

extend type Mutation {
  "Admin. Changed: for an email no verified user has, creates an invitation and emails a link."
  inviteUser(email: String!, role: Role!): InvitationPayload!
  "Admin. Sends a new link and voids the old one."
  resendInvitation(id: ID!): InvitationPayload!
  "Admin."
  revokeInvitation(id: ID!): DeletePayload!
  "Signed-in user whose verified email equals the invited one (REQ-SEC-014)."
  acceptInvitation(token: String!): InvitationPayload!
}
```
`inviteUser` changes its result type from `MembershipPayload` to `InvitationPayload`. When the email
matches a verified user (CR-039) it still adds the membership at once and returns `membership`; it no
longer answers `USER_NOT_FOUND`.

### 3. Behaviour
- Token: 32 random bytes, base64url, only in the email link `<console>/invite/<token>`; 7-day expiry;
  single use.
- Accept: the user must be signed in, have a verified email equal to the invitation's (case
  ignored) and have signed in through the platform sign-in or the inviting tenant's own provider
  (CR-091); otherwise the same NOT_FOUND as a bad token. An existing membership is left unchanged and
  the invitation is marked accepted.
- Email: through the `Mailer` port; the body names the tenant and the inviter's name, never a role
  description from user input. At most 100 invitation emails per tenant per day.
- Audit: invite, resend, revoke and accept are audited; the token and its hash never appear.

## Options
- **A. Invitation table and an email link (this CR).**
- **B. Create a Cognito user for the email at invite time (AdminCreateUser) and a membership at once.**
  Ties the product to Cognito (ADR-010 says generic OIDC in code), and federated users would get a
  second account.

## Recommendation
Option A (Q-965).

## Frozen contracts
`packages/db/schema` and `apps/api/schema.graphql`, as above.

## Compatibility
`inviteUser`'s result type changes, a breaking change for clients that select `membership` on
`MembershipPayload` by fragment. The only clients are the console and the CLI in this repo (persisted
documents, REQ-API-006), which change in the same work packages. Everything else is additive.

## Open points for the spec owner
1. **Option A or B.** Suggested: A.
2. **Changing `inviteUser`'s result type** versus a new `inviteByEmail` mutation beside it. Suggested:
   change it; one invite action is simpler, and only in-repo clients use it.
3. **Expiry and email limit.** Suggested: 7 days; 100 emails per tenant per day.

## Decision
Approved by the spec owner on 2026-12-28: option A, through Q-965 (a single-use link bound to the verified email). The open points take the suggested answers above: `inviteUser` changes its result type; 7-day expiry; at most 100 invitation emails per tenant per day.
