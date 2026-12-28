# CR-041: A per-tenant MFA policy, set through the API and enforced on every request

Raised by: Planner (P7), from Q-699 and the P7 backlog entry of 2026-12-25 (P6 plan, #325) · Date: 2026-12-26 · Status: approved
Frozen contracts: `apps/api/schema.graphql` (a field on `Tenant` and one mutation) and `packages/ports/src/auth.ts` (`Principal` gains an optional `mfa` flag). `packages/db/schema` does not change (`tenant.settings` is jsonb; `tenantSettingsSchema` is in `packages/domain`, not frozen). `packages/grammar/schema`, `packages/mapping-sdk/index.d.ts` and `packages/tracking/src/keys.ts` do not change.
Blocks: WP-711 (per-tenant MFA policy), which starts only after this CR is approved.
Spec refs: section 15 (REQ-SEC-002 "MFA policy per tenant", REQ-SEC-001, REQ-SEC-005, REQ-SEC-008, role matrix); section 13 (`me`, `Tenant`, REQ-API-002, REQ-API-003); section 7 (`tenant.settings`); section 14 (REQ-WEB-001); ADR-010 (Cognito, generic OIDC in code); CR-039 (access tokens reach the API); Q-699; WP-603b

## Problem
REQ-SEC-002 asks for an MFA policy per tenant. P6 configures one Cognito user pool with MFA
`OPTIONAL` and TOTP (WP-603b, Q-699), so any user may turn MFA on, but nothing makes it required for
a tenant:

1. `tenantSettingsSchema` (`packages/domain/src/config/tenant.ts`) has no MFA field.
2. No GraphQL operation reads or sets tenant settings; `Tenant` has only `id`, `slug` and `name`.
3. `Principal` (`packages/ports/src/auth.ts`) carries no fact about how the user authenticated, so the
   API cannot refuse a session that did not use MFA.

Cognito sets MFA per pool, and one user may belong to several tenants, so the policy has to be
checked by the API per request, against the tenant the request is scoped to.

## Proposed changes

### 1. Section 15: REQ-SEC-002 gains a sentence
> A tenant admin may require MFA for the tenant. When it is required, the API refuses every request
> by a user principal scoped to that tenant whose verified token does not state that MFA was used,
> with a GraphQL error of code `FORBIDDEN` whose `extensions.reason` is `MFA_REQUIRED`. API keys are not affected (REQ-SEC-005). The setting
> change is audited (REQ-SEC-008).

### 2. `apps/api/schema.graphql`
```graphql
type Tenant {
  id: ID!
  slug: String!
  name: String!
  "True when every user of this tenant must sign in with MFA (REQ-SEC-002)."
  mfaRequired: Boolean!
}

type TenantPayload {
  tenant: Tenant
  errors: [UserError!]!
}

extend type Mutation {
  "Admin only. Turns the tenant's MFA requirement on or off (REQ-SEC-002)."
  setTenantMfaRequired(required: Boolean!): TenantPayload!
}
```
The mutation acts on the tenant of the request scope, like every other mutation.

### 3. `packages/ports/src/auth.ts`
```ts
export interface Principal {
  // ...existing fields
  /** Users: true when the verified token states that MFA was used. Absent for API keys. */
  mfa?: boolean;
}
```

### 4. Not frozen
- `tenantSettingsSchema` gains `mfaRequired: z.boolean().optional()` (absent means false).
- The OIDC verifier (`packages/adapters-local/src/token-oidc.ts`) sets `mfa` from the token's `amr`
  claim (RFC 8176): true when it contains `mfa`, `otp` or `hwk`.
- Cognito: user pool access tokens carry no `amr` claim. A pre-token-generation trigger (a small Lambda
  in `infra/cdk`, with its handler in `packages/adapters-aws`) adds `amr: ["mfa"]` to the access token
  when the user has a registered TOTP factor. In a pool with MFA `OPTIONAL`, Cognito makes a user
  with a registered factor use it at every sign-in, so the claim is true exactly when the sign-in used
  MFA. Federated users get the claim from their identity provider through an attribute mapping.
- The console shows `MFA_REQUIRED` as a page that tells the user to turn on MFA in the identity
  provider, with no other data.
- The local identity twin (`mock-oauth2-server`) can issue tokens with and without `amr`.

### 5. Error shape
The refusal reuses the API's existing `FORBIDDEN` GraphQL error (`apps/api/src/auth.ts`, the code a
request for a tenant not joined already gets) with `extensions.reason: "MFA_REQUIRED"` and the message
"This tenant requires multi-factor sign-in. Turn on MFA and sign in again." No code is added to the
`packages/domain/src/errors.ts` catalogue, which describes pipeline and configuration errors.

## Options
- **A. `amr` claim, checked per request (recommended).** As above. Generic OIDC, testable offline with
  the identity twin, and the per-tenant decision stays in the API.
- **B. One pool per tenant, MFA `ON`.** Cognito enforces it, but a user in several tenants needs several
  accounts, and the console's single sign-in (REQ-WEB-001) breaks. Out of proportion.
- **C. Look up the user's MFA setting with `AdminGetUser` on each request.** No token change, but an AWS
  call per request (latency, cost, a new IAM grant for the API) and it says what the user *has*, not
  what the session *used*.

## Recommendation
Option A.

## Frozen contracts

| Contract | Change |
| --- | --- |
| `apps/api/schema.graphql` | `Tenant.mfaRequired`, `TenantPayload`, `setTenantMfaRequired` |
| `packages/ports/src/auth.ts` | `Principal.mfa?: boolean` |
| `packages/db/schema` | None (`tenant.settings` jsonb) |
| Others | None |

## Compatibility
- Additive in the SDL and the port. Existing tenants have no setting, so nothing is refused until an
  admin turns it on.
- An admin who turns it on without MFA themselves would lock themselves out. The mutation refuses
  `required: true` from a principal whose `mfa` is not true (open point 3).
- The emitted SDL and the API report change; the persisted-documents manifest gains one operation.

## Open points for the spec owner
1. **Option A, B or C.** Suggested: A.
2. **Which `amr` values count.** Suggested: `mfa`, `otp`, `hwk` (RFC 8176). An operator may add values per
   environment for a federated provider that uses others.
3. **Lock-out guard.** Suggested: refuse `required: true` unless the caller's own session used MFA.
4. **API keys.** Suggested: unaffected; they are scoped, revocable machine credentials (REQ-SEC-005).
5. **Cognito trigger.** Suggested: the pre-token-generation trigger above. It needs the pool's feature
   plan that allows access-token customisation; if the spec owner prefers not to, Cognito-native users
   cannot satisfy the policy and only federated users can.

## Decision
Approved by the spec owner on 2026-12-26.

## Amendment (2026-12-28, Q-947)
Cognito does not let a pre-token-generation trigger add, override or suppress `amr`. Section 4's
Cognito mechanism therefore reads: the trigger adds `spur_amr: ["mfa"]` to the access token (event
version 2), and the OIDC verifier reads `spur_amr` as it reads `amr`. Decided by the spec owner on 2026-12-28: "Accepted: the trigger writes MFA methods to the custom `spur_amr`
access-token claim, accepted only from the Spur pool issuer in access tokens." The trigger adds the
claim at full sign-in only, not on token refresh, and federated users get none yet (Q-949). Its
`AdminGetUser` call uses `@aws-sdk/client-cognito-identity-provider` (Q-948).
