# WP-603b: CDK Cognito user pool, app client and federation settings
Phase: P6 · Packages: infra/cdk, apps/web (end-to-end sign-in test configuration only, if it needs the pool's client settings) · Depends on: WP-603, WP-532, WP-535
Requirements: REQ-SEC-002, REQ-SEC-013, REQ-API-002, REQ-WEB-001; section 4 (Identity: Cognito OIDC); ADR-010; CR-039 Decision (option D as a second layer); P6 note 4; Q-699

## Goal
The auth stack synthesizes a Cognito user pool that issues the OIDC tokens the API and console
already verify with generic OIDC (ADR-010). The pool requires a verified email at sign-up and maps
only verified email in federation (CR-039 option D, the second layer behind REQ-SEC-013), offers
optional TOTP MFA (Q-699), and has a confidential app client for the console with the authorization
code flow on the console's callback and logout URLs. The API and web functions get `SPUR_OIDC_*` and
`OIDC_*` values from the pool, and `SPUR_OIDC_USERINFO_URI` where discovery does not suffice (P6 note
4). This package holds Cognito, as section 18 places it in WP-603; CR-039 named WP-601, and P6
note 4 let the planner choose.

## Inputs
- `apps/api/src/wiring.ts` (`SPUR_OIDC_ISSUER`, `SPUR_OIDC_AUDIENCE`, `SPUR_OIDC_JWKS_URI`, `SPUR_OIDC_USERINFO_URI`); `apps/web/src/server/env.ts` (`OIDC_ISSUER`, `OIDC_CLIENT_ID`, `OIDC_CLIENT_SECRET`, `OIDC_REDIRECT_URL`, `OIDC_SCOPE`).
- WP-532 (email only from ID token or userinfo with `email_verified`), WP-535 (sign-in hardening), CR-039.
- WP-603 (console domain, web secrets `spur/<env>/web/*`).

## Deliverables
1. **User pool**: sign-in by email, self sign-up off by default (config), email as a required, verified attribute (auto-verify email; unverified users cannot complete sign-in), password policy from config, advanced security per config, MFA `OPTIONAL` with TOTP only (Q-699), deletion protection in `staging` and `prod`.
2. **Federation settings**: a construct option to add SAML or OIDC identity providers from config, whose attribute mapping maps `email` and `email_verified` only from the provider's verified claim; a provider whose config has no verified-email mapping fails synth (CR-039 option D). No provider is added by default.
3. **Hosted domain** (Cognito domain prefix or custom domain from config) and a **confidential app client**: authorization code grant only, scopes `openid email profile`, callback and logout URLs from the console domain, token validity from config, prevent user existence errors on.
4. **Wiring**: the client secret is stored into `spur/<env>/web/oidc-client-secret` (read by WP-603's loader); issuer, client id and audience values flow into the `api` and web server environments; `SPUR_OIDC_USERINFO_URI` is set to the pool's userinfo endpoint (P6 note 4).
5. A note in `infra/cdk/README.md` that per-tenant MFA is not enforced; the gap is already in `specs/backlog/P7.md` (Q-699, decided: P7 backlog).

## Acceptance criteria
- [ ] AC1 The user pool requires email, auto-verifies it, and does not let a user with an unverified email sign in (CR-039 option D, REQ-SEC-013).
- [ ] AC2 A federated provider in config must map `email_verified`; a config without it fails synth with a message naming the provider (CR-039 option D, REQ-SEC-002).
- [ ] AC3 MFA is `OPTIONAL` with TOTP enabled and SMS disabled (REQ-SEC-002, Q-699).
- [ ] AC4 The app client allows only the authorization code grant with `openid email profile`, has a secret, and lists exactly the console's callback and logout URLs (REQ-WEB-001).
- [ ] AC5 The client secret is not in any function environment or template output; it lands in the web secret the console loader reads (REQ-SEC-003).
- [ ] AC6 The `api` environment's `SPUR_OIDC_ISSUER` and `SPUR_OIDC_AUDIENCE` match the pool issuer and client id, and `SPUR_OIDC_USERINFO_URI` is the pool's userinfo endpoint; the web environment's `OIDC_ISSUER` and `OIDC_CLIENT_ID` match (REQ-API-002, P6 note 4).
- [ ] AC7 Self sign-up is off unless config turns it on.
- [ ] AC8 Section 18 minimum "sign-in works in test account": the console sign-in end-to-end test passes against `mock-oauth2-server` configured like the pool's app client (authorization code, the same scopes, callback and logout URLs); sign-in on the deployed pool is a G6 checklist step (Q-690).

## Test plan
- Assertion tests for the auth stack, including the federation mapping refusal (AC2) and environment cross-checks between the pool and the functions (AC6).

## Out of scope
- Per-tenant MFA enforcement (Q-699, P7). Any change to token verification code (WP-532, WP-535 already did it). Real sign-in against a deployed pool (Q-690: in the G6 checklist).

## Size
About 500 to 800 changed lines with tests.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
