# WP-711: Per-tenant MFA policy (CR-041)
Phase: P7 · Packages: apps/api (`schema.graphql`, auth check, `setTenantMfaRequired` resolver), packages/ports (`auth.ts` `Principal.mfa`), packages/domain (`tenantSettingsSchema.mfaRequired`), packages/graphql (schema, resolver, emitted SDL, mock), packages/adapters-local (`token-oidc.ts` `amr` mapping), packages/adapters-aws (pre-token-generation handler), infra/cdk (trigger on the user pool), apps/web (MFA-required page, tenant setting toggle on the admin screen), compose identity twin config · Depends on: WP-603b, WP-532, WP-535, WP-505, WP-512
Requirements: REQ-SEC-002, REQ-SEC-001, REQ-SEC-005, REQ-SEC-008; section 13; section 15 role matrix; CR-041; Q-699; P7 backlog entry of 2026-12-25 (Q-699, P6 plan #325)
Start condition: CR-041 has `Status: approved`. A builder that finds this unmet reports BLOCKED and stops; the factory's status script reads only WP ids, so it may list this package as ready.

## Goal
A tenant admin can require MFA for the tenant, and the API then refuses every user request scoped to
that tenant whose token does not state that MFA was used, exactly as CR-041 is approved: a
`mfaRequired` tenant setting, `Tenant.mfaRequired` and `setTenantMfaRequired` in GraphQL,
`Principal.mfa` from the token's `amr` claim, a lock-out guard, and for Cognito a pre-token-generation
trigger that adds the claim. API keys are not affected. Setting changes are audited.

## Inputs
- CR-041 as approved (Decision and open points); `apps/api/src/auth.ts`; `packages/adapters-local/src/token-oidc.ts`; WP-603b's user pool construct; the admin screens of WP-512.

## Deliverables
1. The CR-041 contract changes (SDL, `Principal.mfa`), emitted SDL and mock.
2. The per-request check in the API's authentication path, after the tenant scope is known; the refusal shape of CR-041 section 5.
3. `setTenantMfaRequired` (admin only) with the lock-out guard and an audit event.
4. `amr` mapping in the OIDC verifier; the identity twin issues tokens with and without `amr`.
5. Cognito pre-token-generation handler in `packages/adapters-aws` and its wiring in `infra/cdk`.
6. Console: an MFA-required page and a toggle on the tenant admin screen.

## Acceptance criteria
- [ ] AC1 With `mfaRequired` on, a user token without `amr` containing `mfa`, `otp` or `hwk` is refused for that tenant with `FORBIDDEN` and `reason: MFA_REQUIRED`; the same user's request for another tenant without the setting succeeds (REQ-SEC-002, CR-041).
- [ ] AC2 A token with `amr: ["mfa"]` passes; an API key request passes regardless of the setting (CR-041 open point 4).
- [ ] AC3 `setTenantMfaRequired(true)` by an admin whose own token lacks MFA is refused with a `UserError`; by an admin with MFA it succeeds and writes an audit event with before and after values (REQ-SEC-008).
- [ ] AC4 Non-admin roles get `FORBIDDEN` from the mutation (section 15).
- [ ] AC5 `Tenant.mfaRequired` reads false for a tenant with no setting.
- [ ] AC6 The pre-token-generation handler adds `amr: ["mfa"]` for a user with a registered TOTP factor and nothing otherwise (unit test with recorded event shapes); a CDK assertion attaches it to the pool.
- [ ] AC7 Console e2e on the local stack: a user without MFA in a tenant that requires it sees the MFA-required page and no tenant data.
- [ ] AC8 Cross-tenant test: the setting of tenant A never affects tenant B (REQ-SEC-001).

## Test plan
API unit and integration tests with the identity twin; verifier unit tests; handler unit tests; CDK assertions; one console e2e test.

## Out of scope
SMS MFA. Per-user MFA management screens (the identity provider owns enrolment). Anything CR-041 does not approve.

## Size
About 900 to 1,300 changed lines, not counting the emitted SDL and API report.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
