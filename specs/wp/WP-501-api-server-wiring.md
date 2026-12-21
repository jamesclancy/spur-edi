# WP-501: API server wiring: auth, tenant scope, DataLoader, errors, entry points
Phase: P5 · Packages: apps/api, packages/graphql, packages/db (migrations and identity repositories only), packages/adapters-local · Depends on: WP-003, WP-005, WP-008, WP-405
Requirements: REQ-API-002, REQ-API-003, REQ-API-004, REQ-API-007 (user and tenant loaders only; the rest moved to WP-513), REQ-API-010 (`/healthz`, `/readyz`, and mounting the WP-405 `http-in` handler per Q-052), REQ-ARC-002, REQ-ARC-005, REQ-SEC-001, REQ-SEC-002, REQ-SEC-005, REQ-CON-003, REQ-CON-008; section 15 role matrix

## Goal
The GraphQL API stops running on stubs and becomes the real server the console and CLI call. A request carries an OIDC bearer token or an API key. The server verifies it, works out the caller's tenant and role from the token and the membership table (never from client input alone), and builds a per-request context. That context holds the principal, the clock, the port adapters chosen by `SPUR_RUNTIME`, per-request DataLoaders and a data-source seam. Scope-auth enforces the section 15 role matrix on every field that reads payloads or changes state. Errors follow REQ-API-004. Two thin entry points serve the same Yoga instance: `local.ts` on port 4000 and `lambda.ts`. `local.ts` also mounts the P4 `http-in` handler, so local partners can post files to the API server (Q-052). `pnpm api:mock` keeps working on the WP-008 fixtures, so the console lane (WP-506 to WP-512) is never blocked.

Split on 2026-12-21 after PR #32, per this package's Size rule: depth and cost limits (AC6), loaders for the remaining relations (AC7), trusted documents (AC8), the audit writer (AC10) and upload staging (AC11) moved to WP-513, with their deliverables. Criterion numbers are kept; the moved ones are marked.

## Inputs
- Section 13 rules, section 15 (role matrix, REQ-SEC-001, 002, 005), section 4 (local and AWS topology, REQ-ARC-002, REQ-ARC-005), section 14 REQ-WEB-002 (the web app sends the user's access token).
- WP-008: Pothos builder with scope-auth, relay, zod and dataloader plugins; schema modules; mock world and `createStubContext`; `apps/api/src/mock.ts`.
- WP-003: `TokenVerifier`, `Principal`, `Clock`, `BlobStore` ports; `StaticTokenVerifier`; `create-adapters.ts`.
- WP-405: `createHttpInHandler(deps)` in `packages/channels`, a Fetch API handler for `POST /inbound/{tenant}/{channel}` (signature, idempotency and storage are its own).
- WP-005: Drizzle schema, `withTenant`, `spur_app_user_by_oidc_subject`, `api_key` table, `hashApiKey` and `verifyApiKey`.
- ADR-010 (Cognito, generic OIDC in code), ADR-011 (Yoga 5, Pothos, Zod 4, Powertools).
- Open: Q-022 (authentication error codes; take its conservative reading).
- Decided questions this package follows: Q-052 point 1 (WP-501 mounts `http-in` locally; WP-602 wraps it for Lambda), Q-069 (dependencies: `jose`), Q-070 (tenant selection and user provisioning), Q-071 (API key scopes), Q-075 points 1 and 2 (error mapping). Q-069 points 2 and 3, Q-073 and Q-075 point 3 now belong to WP-513. `SPEC-Q` markers for these may stay as pointers to the decisions.

## Deliverables
- **Context and data-source seam** (`packages/graphql/src/context.ts`, `packages/graphql/src/sources/`): `SpurContext` carries `{ principal, clock, sources, loaders }`, plus the WP-008 mock world and `data` that unconverted areas still read. `sources` holds the identity area, implemented over the mock world by `createMockSources(world)` and over Postgres in `apps/api`. `me`, `Membership.user`, `Membership.tenant` and the `createdBy` and `actor` relations read through it. The sub-interfaces for the other areas, `audit` and `log` on the context are WP-513.
- **DataLoader** (REQ-API-007, identity part): per-request loaders for users and tenants, built on a batch `getMany(ids)` of the identity source. Loaders for the other relations are WP-513.
- **Authentication** (REQ-API-003, REQ-SEC-002):
  - `OidcTokenVerifier` in `packages/adapters-local` (generic OIDC, no AWS SDK): verifies JWT signature against the issuer's JWKS (cached), `iss`, `aud` or `client_id`, `exp`, `nbf` and `token_use` where present. Configured by issuer URL and audience, so the same code serves `mock-oauth2-server` locally and Cognito in AWS (ADR-010).
  - `ApiKeyVerifier`: keys arrive as `Authorization: Bearer spur_...` or `x-api-key`. Lookup goes through a security-definer function added in a new migration (the raw key is never stored; REQ-SEC-005). `last_used_at` is updated at most once a minute per key. Revoked keys fail.
  - Tenant resolution and principal construction per Q-070: tenant from the verified identity plus the membership table. `me` works before a tenant is chosen.
  - User provisioning per Q-070: on first sign-in, a security-definer function inserts the `app_user` row for the verified subject. `app_user` stays read-only for `spur_app`.
  - New migration `packages/db/migrations/0002_*.sql` for the controlled functions above (lookup of a user's memberships across tenants, API key lookup, user upsert by subject). No change to `packages/db/schema` (frozen).
- **Authorization** (REQ-API-003, section 15): scope-auth with hierarchical roles (admin ⊇ developer ⊇ operator ⊇ viewer). Every `Mutation` field and every field that reads payloads (`Artifact.downloadUrl`, `Artifact.tree`) carries the minimum role from the section 15 matrix. Tool mutations take the role of the screen they belong to: `parseSample`, `testMapping`, `saveMappingDraft` and `upsertMappingTestCase` need developer (edit grammars and mappings), `dryRunRoute` and `testChannel` need developer (edit routes and channels), and `createUpload` takes the role of its purpose (`INBOUND` operator, `CONFIG_BUNDLE` admin, others developer). API key principals are limited further by their scopes (Q-071). A schema-walking test lists every mutation and payload field with its scope.
- **Errors** (REQ-API-004): mutation validation problems stay `UserError`s. Auth and system failures are GraphQL errors with `extensions.code` in `UNAUTHENTICATED`, `FORBIDDEN`, `NOT_FOUND`, `CONFLICT`, `RATE_LIMITED`, `INTERNAL`. `SpurError` codes map per Q-075 (`NOT_FOUND` to `NOT_FOUND`; `CONFLICT` and `ILLEGAL_TRANSITION` to `CONFLICT`; everything else to `INTERNAL`). Invalid query arguments keep `BAD_USER_INPUT` (Q-075). Internal messages and stack traces never reach the client. Production masks unexpected errors as `INTERNAL`.
- **Moved to WP-513:** the depth and cost rule (REQ-API-007), trusted documents (REQ-API-006), the audit writer `ctx.audit.record` (REQ-API-008, REQ-SEC-008), and upload staging keys with `resolveUploadKey` (REQ-API-005, Q-073). `createUpload` keeps its scope from the Authorization deliverable here; its staging-key behaviour is WP-513.
- **Entry points** (REQ-ARC-005, REQ-API-010): `apps/api/src/server.ts` builds the Yoga instance from a dependency object. `apps/api/src/local.ts` serves it on port 4000 with `GET /healthz` (process up) and `GET /readyz` (Postgres reachable and adapters constructed). `apps/api/src/lambda.ts` is a thin API Gateway HTTP API v2 handler around the same instance. `SPUR_RUNTIME=aws|local|memory` selects adapters (REQ-ARC-002). Root script `pnpm dev:api` starts `local.ts`.
- **Inbound HTTP route** (REQ-API-010, Q-052 point 1): `local.ts` routes `POST /inbound/{tenant}/{channel}` to the WP-405 `createHttpInHandler`, built with the local adapters (config snapshots, tracking store, `ReceiveSink`, secrets, `Clock`) and passed the Fetch `Request` unchanged (raw body, headers). The route sits outside GraphQL and the OIDC or API key context above: the handler authenticates the call itself. The Lambda wrapper for the same handler is WP-602.
- **Logging** (REQ-CON-008): one structured log line per operation with `tenantId`, operation name, duration and error code. Never variables, payloads, tokens or secrets.
- **Allowed new dependencies** (Q-069, ADR-011 P5 table): `jose` (JWT and JWKS verification), passing the section 17 license gate. `@graphql-yoga/plugin-persisted-operations` moved to WP-513.

## Acceptance criteria
- [ ] AC1 A request without credentials, or with an expired, wrongly signed, wrong-audience or malformed JWT, gets a GraphQL error with `extensions.code = UNAUTHENTICATED` and no data. A valid token from the local `mock-oauth2-server` issuer is accepted (REQ-API-003, REQ-SEC-002).
- [ ] AC2 A valid API key authenticates. A revoked key and an unknown key get `UNAUTHENTICATED`. `last_used_at` is set after use. No raw key appears in the database or the logs (REQ-SEC-005).
- [ ] AC3 The principal's tenant comes from the verified identity and membership per Q-070. A user who names a tenant they are not a member of gets `FORBIDDEN`, and no tenant id in operation variables changes the tenant scope (REQ-SEC-001).
- [ ] AC4 A schema-walking test asserts that every `Mutation` field and every payload-reading field has an auth scope equal to the section 15 minimum role. A table-driven test calls one representative operation per matrix row with each of the four roles and gets data or `FORBIDDEN` exactly as the matrix says (REQ-API-003).
- [ ] AC5 An API key whose scopes are narrower than its user's role is held to its scopes (Q-071).
- AC6 Moved to WP-513.
- AC7 Moved to WP-513.
- AC8 Moved to WP-513.
- [ ] AC9 A resolver throwing `SpurError('NOT_FOUND')` yields `extensions.code = NOT_FOUND`. An unexpected `Error` yields `INTERNAL` with a generic message and no stack in the response. Mutation input validation still returns `UserError` with `field`, `code`, `message` (REQ-API-004).
- AC10 Moved to WP-513.
- AC11 Moved to WP-513.
- [ ] AC12 `local.ts` serves the schema on port 4000. `GET /healthz` returns 200. `GET /readyz` returns 200 with Postgres up and 503 with it down. `lambda.ts` answers an API Gateway v2 event for the same operation with the same body as the local server (REQ-API-010, REQ-ARC-005).
- [ ] AC13 `pnpm api:mock` still starts and answers every WP-008 smoke query through `createMockSources` (WP-008 AC6 stays green).
- [ ] AC14 `me` returns the caller's user and every membership across tenants. A first sign-in creates exactly one `app_user` row, and a repeat sign-in creates none (Q-070).
- [ ] AC15 The emitted `apps/api/schema.graphql` is unchanged (frozen; REQ-API-001).
- [ ] AC16 With `local.ts` running, a correctly signed `POST /inbound/{tenant}/{channel}` for an active `http-in` channel gets `202` with an artifact id, and the artifact exists in the local tracking store. A request with a bad signature gets `401` and stores nothing. The response is the WP-405 handler's, unchanged by the API server (REQ-API-010, Q-052).

## Test plan
- Unit tests in `packages/graphql/test/` for scope mapping (AC4, AC5) and error mapping (AC9).
- Verifier tests in `packages/adapters-local/test/` with a locally generated JWKS and signed tokens (AC1). No network.
- Integration tests in `apps/api/test/` with Testcontainers Postgres (WP-005 migrations and seed) for API keys, tenant resolution, provisioning and cross-tenant checks (AC2, AC3, AC14). One test against the compose `mock-oauth2-server` is tagged integration.
- Entry-point tests: in-process `local.ts` and a recorded API Gateway v2 event through `lambda.ts` (AC12). In-process `local.ts` with memory adapters and a seeded `http-in` channel for AC16. Mock server smoke (AC13).
- Test names carry ids, for example `REQ-API-003 operator cannot call upsertPartner`.

## Out of scope
- Everything moved to WP-513: depth and cost limits, loaders for relations other than user and tenant, `Sources` sub-interfaces for areas other than identity, trusted documents, `ctx.audit`, `ctx.log`, upload staging keys and `resolveUploadKey`.
- Real resolvers for config, grammars, mappings, monitoring and admin areas (WP-502 to WP-505).
- The `http-in` handler's own behaviour: authentication, signature and timestamp checks, idempotency and storage (WP-405). The `inbound-http` Lambda (WP-602).
- CDK wiring of the Lambda, Cognito user pool and API Gateway (WP-602, WP-603).
- The web app's session handling and Codegen manifest generation (WP-506).
- Any edit to `apps/api/schema.graphql`, `packages/ports/src` or `packages/db/schema`. If one is needed, write a CR and stop.

## Size
This package converts only the identity area to the seam. It was split after PR #32: the remaining criteria are WP-513.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
