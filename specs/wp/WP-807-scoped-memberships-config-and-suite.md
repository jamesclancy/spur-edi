# WP-807: Partner-scoped memberships: config paths, `setMemberScope` and the cross-scope suite
Phase: P8 · Packages: packages/graphql (config and admin resolvers, `setMemberScope`, API key creation), packages/db (members and api-keys repositories), apps/api (`schema.graphql`, emitted SDL) · Depends on: WP-806, WP-502, WP-502b, WP-503, WP-505, WP-804
Requirements: REQ-SEC-015, REQ-SEC-001, REQ-SEC-005, REQ-SEC-008; section 15 role matrix; CR-090; Q-966; Q-071

## Goal
Admins set and clear a member's scope; invitations can carry a scope. Scoped principals read only
their partners among config items and get FORBIDDEN on every other config, counter, audit and admin
field. API keys created by a scoped member carry the scope. A cross-scope test suite covers every
query and mutation in the schema, so a new field cannot skip the check unnoticed.

## Inputs
WP-806's `partnerScope`; config resolvers (WP-502, WP-502b, WP-503) and admin resolvers (WP-505);
invitations (WP-804).

## Deliverables
1. `setMemberScope` and the `scope` argument of `inviteUser`, copied to the membership on accept;
   audited.
2. Config field guards: partners filtered to scope; every other config, counter, audit and admin
   field FORBIDDEN for scoped principals.
3. API keys: a key created by a scoped member stores no scope of its own; at verification its
   effective scope is its creator's current scope (Q-071 pattern).
4. A schema-driven suite that walks every query and mutation field of the emitted SDL and asserts a
   classification (scoped-filtered, scoped-forbidden, scope-free like `me`), failing on any
   unclassified field.

## Acceptance criteria
- [ ] AC1 `setMemberScope` on an Operator or Viewer stores the scope, audits before and after, and the
  next request sees it; on an Admin or Developer it answers a `UserError` (CR-090).
- [ ] AC2 A scoped viewer's `partners` lists only in-scope partners; `partner(id)` of another partner
  answers NOT_FOUND; `channels`, `routes`, `translationRules`, `grammars`, `mappings`, `codeLists`,
  `counters`, `auditEvents`, `members` and `apiKeys` answer FORBIDDEN (REQ-SEC-015).
- [ ] AC3 A key created by a scoped operator sees only the scope; narrowing the creator's scope narrows
  the key at once; removing the creator's scope does not widen the key beyond what the creator now has
  (Q-071).
- [ ] AC4 An invitation with a scope produces a scoped membership on accept.
- [ ] AC5 The schema walk classifies every field; adding an unclassified field to the SDL in a test
  fixture makes the suite fail.
- [ ] AC6 Cross-tenant tests stay green (REQ-SEC-001).

## Test plan
Resolver tests; the schema-walk suite; repository tests against Postgres.

## Out of scope
Console (WP-808).

## Frozen contracts
`apps/api/schema.graphql` through CR-090.

## Size
About 1,000 to 1,300 changed lines, not counting the emitted SDL.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
