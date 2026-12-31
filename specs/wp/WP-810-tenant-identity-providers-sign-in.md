# WP-810: Tenant identity providers: sign-in discovery, tenant binding and console
Phase: P8 · Packages: apps/web (sign-in page, `/admin/sign-in` screen), packages/graphql and apps/api (token claim to `Principal.identityProvider`, membership binding, invitation rule), infra/cdk (pre-token trigger claim) · Depends on: WP-809, WP-804, WP-506, WP-535, WP-711
Requirements: REQ-SEC-016, REQ-SEC-014, REQ-SEC-002, REQ-WEB-002, REQ-WEB-007; section 14 screens (Sign-in); CR-091; Q-967

## Goal
Sign-in asks for an email first and sends users of a verified domain to their tenant's provider. A user
who signs in through a tenant's provider can use that tenant only, and invitations and `inviteUser`
refuse users of other tenants' providers. Admins manage the provider and domains in the console.

## Inputs
WP-809's operations and tables; the pre-token-generation trigger (WP-711, CR-041); the token verifier
and auth path; the sign-in route handlers (WP-535).

## Deliverables
1. The pre-token trigger copies the provider name from the user's `identities` attribute into an
   access-token claim; the verifier maps it to `Principal.identityProvider`.
2. Binding: a principal with a tenant provider is refused (FORBIDDEN) on any other tenant, and `me`
   lists only that tenant's membership. Providers configured in CDK (platform providers) are not bound.
3. Invitation accept and `inviteUser` matching refuse users whose provider belongs to another tenant.
4. Sign-in page: email step, `signInOptions`, then the authorization request with the provider hint;
   otherwise the platform sign-in.
5. `/admin/sign-in` screen: provider form (client secret write-only), domain list with TXT values,
   verify, enable; a notice that federated sign-ins do not satisfy the tenant MFA policy yet (Q-967).

## Acceptance criteria
- [ ] AC1 A token whose provider claim names tenant A's provider is refused on tenant B with FORBIDDEN,
  and `me` lists only tenant A, even when the user's email matches a membership in B (REQ-SEC-016).
- [ ] AC2 Such a user cannot accept tenant B's invitation, and `inviteUser` in B does not match them
  (REQ-SEC-014).
- [ ] AC3 A token with no provider claim, or a platform provider's name, behaves as before.
- [ ] AC4 The sign-in page sends an email of a verified, enabled domain to that provider and every other
  email to the platform sign-in, without saying which domains exist.
- [ ] AC5 The trigger change is covered by its unit test and the CDK snapshot; a provider name can come
  only from the `identities` attribute, which no app client can write.
- [ ] AC6 Playwright journey on the local stack with `mock-oauth2-server` as the tenant provider: an
  admin adds the provider and a domain (TXT check stubbed by the local adapter), a user of that domain
  signs in through it; axe finds no serious issue.

## Blocking before go-live (Q-1067c)
Tenant SSO must not be enabled in any real environment until this is fixed (spec owner, 2026-12-30).
WP-810, or a small dedicated WP, makes auth-stack deploys preserve tenant providers on the console
app client: today a deploy writes back the template's `SupportedIdentityProviders` and drops them.
The fix (the API owns the list, or re-applies the enabled providers from the database) also covers:
- WP-809 review note 1: concurrent `setEnabled` calls read and write the shared provider list, so one
  tenant's toggle can drop another tenant's provider while both rows say enabled.
- WP-809 review note 4: until deliverable 1 binds the provider in the token path, an enabled tenant
  provider on the shared pool can assert any verified email.

Status (spec owner, 2026-12-30, PR #457): the unbound token path (review note 4) and the
concurrent `setEnabled` race (review note 1) are fixed by WP-810. The deploy reset of the console
client's provider list moves to WP-810b, a separate P8 work package; tenant SSO stays off in real
environments until WP-810b lands.

Go-live check (PR #457 review): browsers may apply the CSP `form-action` rule to the redirect chain
from Cognito on to a tenant's external identity provider, not only to the first hop to Cognito. The
local mock provider cannot show this. Check it with a real external provider before go-live
(WP-810b AC11).

## Test plan
Verifier and auth tests with crafted tokens; trigger unit test; component tests; one Playwright
journey.

## Out of scope
Several providers per tenant; just-in-time memberships (Q-967); federated MFA.

## Frozen contracts
None beyond CR-091, implemented in WP-809.

## Size
About 1,100 to 1,400 changed lines.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
