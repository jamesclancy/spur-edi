# WP-501: API server wiring: auth, tenant scope, DataLoader, errors, entry points
Phase: P5 · Packages: apps/api, packages/graphql, packages/db (migrations and identity repositories only), packages/adapters-local · Depends on: WP-003, WP-005, WP-008
Requirements: REQ-API-002, REQ-API-003, REQ-API-004, REQ-API-005, REQ-API-006, REQ-API-007, REQ-API-008, REQ-API-010 (`/healthz`, `/readyz` only), REQ-ARC-002, REQ-ARC-005, REQ-SEC-001, REQ-SEC-002, REQ-SEC-005, REQ-SEC-008, REQ-CON-003, REQ-CON-008; section 15 role matrix

## Goal
The GraphQL API stops running on stubs and becomes the real server the console and CLI call. A request carries an OIDC bearer token or an API key. The server verifies it, works out the caller's tenant and role from the token and the membership table (never from client input alone), and builds a per-request context. That context holds the principal, the clock, the port adapters chosen by `SPUR_RUNTIME`, per-request DataLoaders and a data-source seam. Scope-auth enforces the section 15 role matrix on every field that reads payloads or changes state. Errors follow REQ-API-004. Production accepts only trusted documents, and every operation has depth and cost limits. A shared audit writer records every mutation. Two thin entry points serve the same Yoga instance: `local.ts` on port 4000 and `lambda.ts`. `pnpm api:mock` keeps working on the WP-008 fixtures, so the console lane (WP-506 to WP-512) is never blocked.

## Inputs
- Section 13 rules, section 15 (role matrix, REQ-SEC-001, 002, 005, 008), section 4 (local and AWS topology, REQ-ARC-002, REQ-ARC-005), section 14 REQ-WEB-002 (the web app sends the user's access token).
- WP-008: Pothos builder with scope-auth, relay, zod and dataloader plugins; schema modules; mock world and `createStubContext`; `apps/api/src/mock.ts`.
- WP-003: `TokenVerifier`, `Principal`, `Clock`, `BlobStore` ports; `StaticTokenVerifier`; `create-adapters.ts`.
- WP-005: Drizzle schema, `withTenant`, `spur_app_user_by_oidc_subject`, `api_key` table, `hashApiKey` and `verifyApiKey`.
- ADR-010 (Cognito, generic OIDC in code), ADR-011 (Yoga 5, Pothos, Zod 4, Powertools).
- Open questions this package depends on: Q-022 (authentication error codes), Q-069 (dependencies), Q-070 (tenant selection and user provisioning), Q-071 (API key scopes), Q-073 (upload staging keys), Q-075 (error mapping and cost limit).

## Deliverables
- **Context and data-source seam** (`packages/graphql/src/context.ts`, `packages/graphql/src/sources/`): `SpurContext` becomes `{ principal, clock, sources, loaders, audit, log }`. `sources` is an interface with one sub-interface per area (identity, partners, channels, routes, rules, grammars, mappings, code lists, counters, artifacts and runs, stats, admin, uploads). The WP-008 mock world implements every area as `createMockSources(world)`. This package moves the identity area (`me`, `Membership.user`, `Membership.tenant`) and the shared relation loaders onto the seam. Each later API package (WP-502 to WP-505) moves its own area's resolvers from `ctx.data` to `ctx.sources` and adds the real implementation. Until then an area keeps reading the mock world through its mock source.
- **DataLoader** (REQ-API-007): a loader factory per request for every id-to-record relation the schema exposes (partner, partner group, channel, route, envelope profile, mapping, mapping version, user, run). Each is built on a batch `getMany(ids)` method of its source. No resolver calls a source per parent row.
- **Authentication** (REQ-API-003, REQ-SEC-002):
  - `OidcTokenVerifier` in `packages/adapters-local` (generic OIDC, no AWS SDK): verifies JWT signature against the issuer's JWKS (cached), `iss`, `aud` or `client_id`, `exp`, `nbf` and `token_use` where present. Configured by issuer URL and audience, so the same code serves `mock-oauth2-server` locally and Cognito in AWS (ADR-010).
  - `ApiKeyVerifier`: keys arrive as `Authorization: Bearer spur_...` or `x-api-key`. Lookup goes through a security-definer function added in a new migration (the raw key is never stored; REQ-SEC-005). `last_used_at` is updated at most once a minute per key. Revoked keys fail.
  - Tenant resolution and principal construction per Q-070: tenant from the verified identity plus the membership table. `me` works before a tenant is chosen.
  - User provisioning per Q-070: on first sign-in, a security-definer function inserts the `app_user` row for the verified subject. `app_user` stays read-only for `spur_app`.
  - New migration `packages/db/migrations/0002_*.sql` for the controlled functions above (lookup of a user's memberships across tenants, API key lookup, user upsert by subject). No change to `packages/db/schema` (frozen).
- **Authorization** (REQ-API-003, section 15): scope-auth with hierarchical roles (admin ⊇ developer ⊇ operator ⊇ viewer). Every `Mutation` field and every field that reads payloads (`Artifact.downloadUrl`, `Artifact.tree`) carries the minimum role from the section 15 matrix. Tool mutations take the role of the screen they belong to: `parseSample`, `testMapping`, `saveMappingDraft` and `upsertMappingTestCase` need developer (edit grammars and mappings), `dryRunRoute` and `testChannel` need developer (edit routes and channels), and `createUpload` takes the role of its purpose (`INBOUND` operator, `CONFIG_BUNDLE` admin, others developer). API key principals are limited further by their scopes (Q-071). A schema-walking test lists every mutation and payload field with its scope.
- **Errors** (REQ-API-004): mutation validation problems stay `UserError`s. Auth and system failures are GraphQL errors with `extensions.code` in `UNAUTHENTICATED`, `FORBIDDEN`, `NOT_FOUND`, `CONFLICT`, `RATE_LIMITED`, `INTERNAL`. `SpurError` codes map per Q-075. Internal messages and stack traces never reach the client. Production masks unexpected errors as `INTERNAL`.
- **Limits** (REQ-API-007): depth limit 10, and a cost limit per operation where list fields multiply by their `first` argument (default value and configuration per Q-075). Breaches are rejected before execution.
- **Trusted documents** (REQ-API-006): with `SPUR_ENV=production` (or the builder's documented equivalent) the server accepts only operations whose hash is in the loaded persisted-document manifests (web and CLI builds), and rejects ad-hoc queries. Development allows ad-hoc queries and GraphiQL. The manifest format matches the GraphQL Codegen client preset `persistedDocuments` output that WP-506 produces.
- **Audit writer** (REQ-API-008, REQ-SEC-008): `ctx.audit.record({ action, entityType, entityId, before, after })` writes `audit_event` in the mutation's tenant transaction, with `actor_id` from the principal and `at` from the `Clock`. Values under secret-named keys, and every value of `setChannelSecret`, are redacted before writing. Later packages call it from every mutation.
- **Uploads** (REQ-API-005): `createUpload(purpose, filename)` returns a presigned PUT URL valid for 300 seconds, under the staging key layout of Q-073. Each later mutation that takes an `uploadKey` calls a shared `resolveUploadKey(ctx, key, purpose)`, which rejects keys outside the caller's tenant and purpose prefix.
- **Entry points** (REQ-ARC-005, REQ-API-010): `apps/api/src/server.ts` builds the Yoga instance from a dependency object. `apps/api/src/local.ts` serves it on port 4000 with `GET /healthz` (process up) and `GET /readyz` (Postgres reachable and adapters constructed). `apps/api/src/lambda.ts` is a thin API Gateway HTTP API v2 handler around the same instance. `SPUR_RUNTIME=aws|local|memory` selects adapters (REQ-ARC-002). Root script `pnpm dev:api` starts `local.ts`.
- **Logging** (REQ-CON-008): one structured log line per operation with `tenantId`, operation name, duration and error code. Never variables, payloads, tokens or secrets.
- **Allowed new dependencies**: per Q-069 (JWT and JWKS verification, Yoga persisted-operations support), each passing the section 17 license gate.

## Acceptance criteria
- [ ] AC1 A request without credentials, or with an expired, wrongly signed, wrong-audience or malformed JWT, gets a GraphQL error with `extensions.code = UNAUTHENTICATED` and no data. A valid token from the local `mock-oauth2-server` issuer is accepted (REQ-API-003, REQ-SEC-002).
- [ ] AC2 A valid API key authenticates. A revoked key and an unknown key get `UNAUTHENTICATED`. `last_used_at` is set after use. No raw key appears in the database or the logs (REQ-SEC-005).
- [ ] AC3 The principal's tenant comes from the verified identity and membership per Q-070. A user who names a tenant they are not a member of gets `FORBIDDEN`, and no tenant id in operation variables changes the tenant scope (REQ-SEC-001).
- [ ] AC4 A schema-walking test asserts that every `Mutation` field and every payload-reading field has an auth scope equal to the section 15 minimum role. A table-driven test calls one representative operation per matrix row with each of the four roles and gets data or `FORBIDDEN` exactly as the matrix says (REQ-API-003).
- [ ] AC5 An API key whose scopes are narrower than its user's role is held to its scopes (Q-071).
- [ ] AC6 A query nested 11 levels deep is rejected before execution. A query whose computed cost exceeds the configured limit is rejected before execution. Both fail with a GraphQL error and run no resolver (REQ-API-007).
- [ ] AC7 Resolving `partners(first: 50) { edges { node { groups { members { id } } } } }` calls the partner group source's batch method once per nesting level, not once per partner, as counted by a spy on the source (REQ-API-007).
- [ ] AC8 With production mode on, an operation not in the manifest is rejected and a manifest operation sent by hash runs. In development mode ad-hoc queries run and GraphiQL loads (REQ-API-006).
- [ ] AC9 A resolver throwing `SpurError('NOT_FOUND')` yields `extensions.code = NOT_FOUND`. An unexpected `Error` yields `INTERNAL` with a generic message and no stack in the response. Mutation input validation still returns `UserError` with `field`, `code`, `message` (REQ-API-004).
- [ ] AC10 `ctx.audit.record` writes one `audit_event` row in the tenant's transaction, with actor and clock time. A `before` or `after` value holding a secret-named key is stored redacted. The row is invisible to another tenant (REQ-API-008, REQ-SEC-008, REQ-SEC-001).
- [ ] AC11 `createUpload` returns a URL valid for 300 seconds and a key under the caller's tenant staging prefix. `resolveUploadKey` rejects a key of another tenant or another purpose (REQ-API-005, REQ-SEC-001).
- [ ] AC12 `local.ts` serves the schema on port 4000. `GET /healthz` returns 200. `GET /readyz` returns 200 with Postgres up and 503 with it down. `lambda.ts` answers an API Gateway v2 event for the same operation with the same body as the local server (REQ-API-010, REQ-ARC-005).
- [ ] AC13 `pnpm api:mock` still starts and answers every WP-008 smoke query through `createMockSources` (WP-008 AC6 stays green).
- [ ] AC14 `me` returns the caller's user and every membership across tenants. A first sign-in creates exactly one `app_user` row, and a repeat sign-in creates none (Q-070).
- [ ] AC15 The emitted `apps/api/schema.graphql` is unchanged (frozen; REQ-API-001).

## Test plan
- Unit tests in `packages/graphql/test/` for scope mapping (AC4, AC5), error mapping (AC9), limits (AC6) and DataLoader batching against spy sources (AC7).
- Verifier tests in `packages/adapters-local/test/` with a locally generated JWKS and signed tokens (AC1). No network.
- Integration tests in `apps/api/test/` with Testcontainers Postgres (WP-005 migrations and seed) for API keys, tenant resolution, provisioning, audit and cross-tenant checks (AC2, AC3, AC10, AC14). One test against the compose `mock-oauth2-server` is tagged integration.
- Entry-point tests: in-process `local.ts` and a recorded API Gateway v2 event through `lambda.ts` (AC12). Mock server smoke (AC13).
- Test names carry ids, for example `REQ-API-003 operator cannot call upsertPartner`.

## Out of scope
- Real resolvers for config, grammars, mappings, monitoring and admin areas (WP-502 to WP-505).
- `POST /inbound/{tenant}/{channel}` (WP-405).
- CDK wiring of the Lambda, Cognito user pool and API Gateway (WP-602, WP-603).
- The web app's session handling and Codegen manifest generation (WP-506).
- Any edit to `apps/api/schema.graphql`, `packages/ports/src` or `packages/db/schema`. If one is needed, write a CR and stop.

## Size
This package converts only the identity area to the seam. If the diff will clearly exceed about 1,500 changed lines, finish AC1 to AC4, AC9, AC12 and AC13 first, then stop and report, so the planner can split limits, trusted documents and uploads into a follow-up.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
