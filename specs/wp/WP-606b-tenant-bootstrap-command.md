# WP-606b: Tenant and first-admin bootstrap through the migrate function
Phase: P6 · Packages: packages/db (repository function), apps/worker (`src/lambda/migrate.ts` command), apps/cli (`spur admin create-tenant`), packages/adapters-aws (Lambda invoke helper for the CLI) · Depends on: WP-606, WP-505, WP-532
Requirements: REQ-DB-001, REQ-SEC-001, REQ-SEC-005, REQ-SEC-008, REQ-SEC-013; section 7 (`tenant`, `app_user`, `membership`, `audit_event`); section 15 role matrix; section 17 (holdout set D: each scenario in a fresh tenant); Q-287 point 5; Q-698

## Goal
An operator can create a tenant and make its first admin in an AWS environment without a GraphQL
change (Q-698). The `migrate` function accepts `{ "command": "create-tenant", "slug", "name",
"adminEmail", "apiKeyName"? }`: it creates the tenant (idempotent on `slug`), and when a user with that
verified email exists it makes them admin and, if `apiKeyName` is given, creates an admin-scoped API
key created by that admin and returns its value once; it audits each change as a system actor. `spur admin create-tenant`
invokes it with the operator's own AWS credentials. The holdout runner's `aws` target (WP-608d) uses
the same command. Q-698 is decided as this reading; mark the code `// Q-698`.

## Inputs
- WP-606 migrate entry and owner credentials; `packages/db` identity functions (`spur_app_user_ids_by_email`, verified emails only, case-insensitive), `withTenant`, audit repository.
- `apps/cli/src/main.ts` (command groups, exit codes 0, 1, 2).
- Q-698 conservative reading.

## Deliverables
1. **Repository function** in `packages/db`: `createTenantWithAdmin({ slug, name, adminEmail, apiKeyName? })`, run as the owner role: inserts the tenant if `slug` is new, otherwise returns the existing one unchanged; finds the user by verified email (REQ-SEC-013); creates an `admin` membership when found and absent; writes an `audit_event` with a system actor; returns `{ tenantId, created, adminAssigned }`. With `apiKeyName`, and only when an admin is assigned, it also creates an API key with scopes `["admin"]` and `created_by` that admin through the existing API key repository (random 32 bytes, salted hash, REQ-SEC-005) and returns the value once as `apiKey`; a repeat call with the same name creates no second key and returns no value.
2. **Migrate command**: validates the payload with Zod (slug format as the domain defines it, name length, email) and calls the function; no other command is added.
3. **CLI**: `spur admin create-tenant --env <name> --slug <slug> --name <name> --admin-email <email> [--api-key-name <name>]` invokes the configured function name with the AWS default credential chain (invoke helper in `packages/adapters-aws`), prints the result (an API key only once, to stdout, never to a log), exits 0 on success, 1 on a refused request, 2 on usage errors.
4. **IAM**: only principals the operator grants can invoke `migrate`; CDK adds no new invoker.

## Acceptance criteria
- [ ] AC1 Integration test (compose Postgres): `create-tenant` creates the tenant; repeating it with the same slug returns the same id with `created: false` and changes nothing (Q-698).
- [ ] AC2 When a user with the verified email exists, they become `admin` of the new tenant; an unverified or absent email creates the tenant with `adminAssigned: false`, and the email comparison ignores case (REQ-SEC-013).
- [ ] AC3 Each call that changes data writes an audit event with a system actor and no secret (REQ-SEC-008).
- [ ] AC4 An invalid payload is refused with `CONFIG_INVALID` naming the field and changes nothing (REQ-CON-003).
- [ ] AC5 Cross-tenant test: the new tenant's admin sees only that tenant through the API's normal resolvers (REQ-SEC-001, REQ-DB-001).
- [ ] AC6 With `apiKeyName` and an assigned admin, the result carries a key that authenticates as admin of that tenant only; only its salted hash is stored; without an assigned admin no key is created; repeating the call creates no second key and returns no value (REQ-SEC-005, Q-698).
- [ ] AC7 CLI unit test with a fake invoker: success exits 0 and prints the tenant id; a refused request exits 1; a missing flag exits 2 with usage.

## Test plan
- `packages/db` integration tests; `apps/cli` unit tests with a fake invoker; the cross-tenant test through the existing API test harness.

## Out of scope
- A GraphQL mutation for tenants (a CR, Q-698). Tenant deletion and per-tenant export (REQ-SEC-009 is not in this package). Running against AWS (Q-690).

## Size
About 500 to 800 changed lines with tests.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
