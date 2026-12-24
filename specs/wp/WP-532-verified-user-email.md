# WP-532: A verified email for user identity and invites (CR-039)
Phase: P5 · Packages: packages/adapters-local (`token-oidc.ts`, a new userinfo client), apps/api (`auth.ts`, `config.ts`, `wiring.ts`), packages/db (one new migration, `src/repositories` for the profile refresh), packages/graphql (`inviteUser` tests and comment only), specs/sections/13-graphql-api.md, specs/sections/15-security-tenancy-and-access.md · Depends on: WP-501, WP-505
Requirements: REQ-SEC-013 (new), REQ-SEC-001, REQ-SEC-002, REQ-API-003, REQ-WEB-001; CR-039 (approved 2026-12-24) option A, sections 1 to 4 and its Decision; Q-072, Q-213; review finding R-02

## Goal
A user's email comes only from the identity provider's userinfo endpoint (or ID token), and only when the provider says it is verified. It is refreshed at sign-in, and `inviteUser` can only match a verified address. Under Cognito, whose access tokens carry no email, users get their email from userinfo, so invites work in the AWS deployment. With an identity provider that lets people sign up with an address they have not proved, an attacker can no longer receive someone else's invite. No frozen contract changes (CR-039 option A).

## Inputs
- CR-039 sections 1 to 4, option A, and the Decision. Open points take the suggested answers: option A; a provider that never sends `email_verified` leaves users without an email, with no per-issuer exception; refresh at first sight of a subject and when the stored profile is older than 24 hours; emails compared in lower case and stored as given; several matches stay `CONFLICT` (Q-213).
- `packages/adapters-local/src/token-oidc.ts`: `VerifiedIdentity`, `claimsSchema`, `OidcTokenVerifier`, OpenID discovery (`#discover`).
- `apps/api/src/auth.ts` (`fromBearer`: `email ?? ''`, `repo.ensureUser`), `apps/api/src/config.ts` (`SPUR_OIDC_*`).
- `packages/db/migrations/0002_identity_functions.sql` (`spur_app_user_ensure`, `ON CONFLICT (oidc_subject) DO NOTHING`), `0003_admin_functions.sql` (`spur_app_user_ids_by_email`, already `lower()` on both sides), `packages/db/src/repositories/members.ts`. `app_user` stays read-only for the application role (Q-004); the frozen `packages/db/schema` does not change.
- `packages/graphql/src/schema/admin.ts` (`inviteUser`: `emailSchema` refuses `''`, `USER_NOT_FOUND`, `CONFLICT`).
- `docker/mock-oauth2-server/config.json`: the seeded users already carry `email_verified: true`.

## Deliverables
1. **Spec text** (CR-039 sections 1 and 2, word for word): section 15 gains REQ-SEC-013 (user email). Section 13 gains the `inviteUser` sentence, as a note under the schema outline next to the mutation. The SDL does not change.
2. **Verifier**: `VerifiedIdentity` gains `emailVerified?: boolean`, and the claims schema reads `email_verified` (boolean, or the strings `"true"` and `"false"`, which some providers send). The access token's `email` is no longer used as the stored email on its own (REQ-SEC-013: "never from an access token alone").
3. **Userinfo client** (`packages/adapters-local`): `fetchUserinfo(accessToken)` calls the provider's `userinfo_endpoint` from the discovery document, or a configured URL, with the caller's bearer token. It validates the answer with Zod (`sub`, `email`, `email_verified`, `name`), refuses an answer whose `sub` differs from the token's subject, caps the response size and has a short timeout. Generic OIDC, no AWS SDK (ADR-010).
4. **Profile refresh** (`apps/api/src/auth.ts`): when a subject is seen for the first time by this process, or its profile was last refreshed more than 24 hours ago (an in-process map per subject, CR-039 option A), the API calls userinfo. It stores `email` only when `email_verified` is true, and stores `''` otherwise. It stores `name` as given, or the verified email, or `''`. A userinfo failure never fails the request: the stored profile stays as it was, and a new user is created with `''`. The refresh time comes from the `Clock` port (REQ-CON-006).
5. **Migration**: a new forward-only migration adds `spur_app_user_refresh_profile(p_oidc_subject text, p_email text, p_name text)`, `SECURITY DEFINER`, `SET search_path = pg_catalog, public`, which updates `email` and `name` of the one row with that subject. It is granted to `spur_app` only. The members repository gains `refreshProfile`. Existing rows get the verified email or `''` at their next refresh.
6. **`inviteUser`**: matching stays `lower(email) = lower(p_email)`, and `''` is never matched (the input schema refuses it). A test proves that an unverified user cannot be found. The resolver comment cites REQ-SEC-013.

## Acceptance criteria
Each security case is a test written first: it fails on main and passes after the change.
- [ ] AC1 Sections 15 and 13 show REQ-SEC-013 and the `inviteUser` sentence as CR-039 words them.
- [ ] AC2 A sign-in whose userinfo answer has `email_verified: false`, or no `email_verified`, stores `''`. `inviteUser` for that address then answers `USER_NOT_FOUND` with the same message as for an address nobody signed in with (REQ-SEC-013, CR-039 section 4).
- [ ] AC3 An access token that carries `email` with `email_verified: true`, while userinfo says the address is not verified, stores `''`: the access token alone is never the source (REQ-SEC-013).
- [ ] AC4 An access token without `email` or `name` (the Cognito shape), with a userinfo answer that has a verified email, stores that email and name. `inviteUser` for it, in any letter case, adds the membership (REQ-SEC-013, CR-039 section 4, open point 4).
- [ ] AC5 A second sign-in more than 24 hours later (fake clock) with a changed, verified address updates the row. `inviteUser` for the old address then answers `USER_NOT_FOUND`. A sign-in within 24 hours makes no userinfo call (CR-039 open point 3).
- [ ] AC6 A userinfo answer whose `sub` is not the token's subject is ignored, and the stored profile is unchanged (REQ-SEC-001).
- [ ] AC7 Userinfo failing (timeout, 500, invalid JSON) does not fail the request: the request succeeds with the profile as stored, or with `''` for a new user (CR-039 section 3).
- [ ] AC8 Two users with the same verified email still make `inviteUser` answer `CONFLICT` (Q-213, CR-039 open point 5).
- [ ] AC9 The migration runs up from empty and again as a no-op. `spur_app` can call `spur_app_user_refresh_profile` and still cannot `UPDATE app_user` directly (Q-004, WP-005 minimum).
- [ ] AC10 Against the local mock-oauth2-server, the seeded admin signs in and gets the verified email through userinfo, and the existing sign-in and invite tests pass (CR-039 section 4, last case).
- [ ] AC11 No log line contains an email address or a userinfo body (REQ-CON-008).

## Test plan
- Unit tests for the verifier claims and the userinfo client with a local HTTP server.
- `apps/api` auth tests with a fake userinfo and a fake clock, for AC2 to AC8.
- A database integration test for the migration and grants (AC9), and the local identity twin test (AC10).
- Test names carry the ids, for example `CR-039 REQ-SEC-013 an unverified email is never matched by inviteUser`.

## Out of scope
- Columns on `app_user` (`email_verified`, `profile_refreshed_at`): CR-039 option B, not chosen.
- Pending invites accepted by link (option C).
- Cognito settings: verified email required at sign-up and in federation mappings (option D), which go into WP-601.
- A per-issuer setting that trusts every email as verified (open point 2, rejected alternative).

## Size
About 800 to 1,100 changed lines with tests.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
