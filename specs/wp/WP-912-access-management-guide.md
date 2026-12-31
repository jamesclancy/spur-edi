# WP-912: Access management guide
Phase: P9 · Packages: docs/guide/admin (access.md, sign-in.md), tools/docs-site (test that ties the role table to the console's role rules) · Depends on: WP-901, WP-903, WP-512, WP-711, WP-803, WP-804, WP-805, WP-806, WP-807, WP-808, WP-809, WP-810, WP-810b, WP-841, WP-841b, WP-838
Requirements: REQ-SEC-002, REQ-SEC-005, REQ-SEC-013 to REQ-SEC-016, REQ-API-013, REQ-API-014, REQ-WEB-004, REQ-WEB-014; section 15 role matrix; Q-965, Q-966, Q-967; Q-1124 (decision: add)

## Goal
A tenant admin can manage, from the guide alone, who uses the tenant and how they sign in. The guide
covers roles, email invitations, removing a member and what happens to their API keys, partner-scoped
memberships, the tenant's own identity provider with verified email domains, the MFA policy, API keys
and rate limits. It is written against the merged P8 behaviour, after the P8 security review (WP-838).

## Inputs
Section 15; REQ-API-013 and REQ-API-014; the Users and keys and Sign-in screens (WP-512, WP-805,
WP-808, WP-810); member removal and key revocation (WP-803, WP-841, WP-841b); the MFA policy (WP-711);
`docs/runbooks/identity-provider-reconcile.md` (operator side, linked, not repeated).

## Deliverables
1. `docs/guide/admin/access.md`:
   - the four roles and what each may do (the section 15 matrix);
   - email invitations: a single-use link that expires after 7 days, the matching verified email, the
     same answer for every bad link, the daily limit, pending invitations and revoking them
     (REQ-SEC-013, REQ-SEC-014);
   - changing a role;
   - removing a member: the last admin is kept, and the member's keys are revoked at once and never
     revived by re-adding them (REQ-API-013);
   - partner-scoped memberships: who they suit, which roles they allow, and what a scoped member sees
     and does not see (REQ-SEC-015);
   - API keys: shown once, scoped, revocable, with last use recorded (REQ-SEC-005);
   - rate limits and the `RATE_LIMITED` answer (REQ-API-014).
2. `docs/guide/admin/sign-in.md`:
   - the tenant's own SAML or OIDC provider, claiming an email domain with a DNS TXT record, turning the
     provider on, and what a user who signs in through it can reach (REQ-SEC-016);
   - the MFA policy, and what a user without MFA sees (REQ-SEC-002).
3. A test that the guide's role table equals the role rules the console uses, so a changed permission
   fails it.

## Acceptance criteria
- [ ] AC1 The guide's role table matches the console's role rules (test) and the section 15 matrix,
  P8 rows included.
- [ ] AC2 The PR description cites a test for each statement about invitations, removal, key
  revocation, scopes and tenant providers; none contradicts the code (REQ-SEC-014 to REQ-SEC-016,
  REQ-API-013).
- [ ] AC3 Examples use invented people, `example.com` domains, and DNS TXT values, keys and tokens that
  are visibly fake.
- [ ] AC4 The pages say that the API enforces every check, and that hiding a control in the console is
  only a convenience (REQ-WEB-004).
- [ ] AC5 `pnpm docs:build` passes its link check, with both pages in the navigation.

## Test plan
Vitest in `tools/docs-site` for the role table; docs link check.

## Out of scope
Changes to access behaviour; how operators set up the platform's own identity provider (runbooks).

## Frozen contracts
None.

## Size
About 600 to 900 changed lines.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
