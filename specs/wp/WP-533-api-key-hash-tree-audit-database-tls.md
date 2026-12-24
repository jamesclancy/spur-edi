# WP-533: API key check off the event loop, audited document trees, database TLS in production
Phase: P5 · Packages: packages/db (`src/api-key.ts`, `src/client.ts`), apps/api (`auth.ts`, `wiring.ts`, `config.ts`), packages/graphql (`schema/runs.ts`) · Depends on: WP-501, WP-504, WP-505
Requirements: REQ-SEC-004, REQ-SEC-005, REQ-SEC-008, REQ-SEC-009, REQ-API-003, REQ-API-008; review findings R-05, R-07, R-08

## Goal
Three small API hardening fixes that need no spec change. An API key request no longer blocks the event loop for a slow hash, and a revoked or unknown key costs no hash at all. Reading a document's tree is audited like a payload download. Under `SPUR_RUNTIME=aws` the API always talks to the database over verified TLS and refuses to start with a URL that turns TLS off.

## Inputs
- R-05: `packages/db/src/api-key.ts` (`hashApiKey`, `verifyApiKey` with `scryptSync`, format `scrypt$N$r$p$<salt>$<hash>`), `apps/api/src/auth.ts` (`fromApiKey`: `row === null || !verifyApiKey(...) || row.revokedAt !== null`). Keys are 32 random bytes (REQ-SEC-005); `api_key.key_hash` is text, and its value names its scheme, so the frozen db schema does not change.
- R-07: `packages/graphql/src/schema/runs.ts` (`downloadUrl` records `artifact.download`; `tree` records nothing). Role matrix: "Download payloads, view trees" is operator and up.
- R-08: `packages/db/src/client.ts` (`ssl: true` gives `{ rejectUnauthorized: true }`), `apps/api/src/wiring.ts` (`createDbClient` with `connectionString` and `applicationName` only), `apps/api/src/config.ts` (`SPUR_RUNTIME`, `SPUR_DATABASE_URL`).

## Deliverables
1. **API key check (R-05).**
   - `fromApiKey` checks `revokedAt` before any hash, and an unknown id or a revoked key answers `UNAUTHENTICATED` without hashing. The answer is the same in all three cases.
   - New keys are hashed with a salted SHA-256: `sha256$<salt base64url>$<hash base64url>`, a 16-byte random salt, compared with `timingSafeEqual`. A slow hash adds nothing for a 32-byte random secret, and REQ-SEC-005 ("salted hashes") still holds.
   - `verifyApiKey` becomes async. It accepts both schemes and verifies old `scrypt$` hashes with the async `crypto.scrypt`, so it never blocks the event loop. Any other prefix is `false`.
2. **Tree audit (R-07).** The `tree` resolver records an `artifact.view` audit entry (entity `artifact`, no payload content, `after: { kind }`) when it returns a tree, once per artifact per request: a request that reads the same tree twice writes one entry. A non-document returns `null` and writes nothing.
3. **Database TLS (R-08).** Under `SPUR_RUNTIME=aws` the API passes `ssl: true` (certificate verified) to `createDbClient`. It refuses to start with `CONFIG_INVALID` when `SPUR_DATABASE_URL` carries `sslmode=disable`, `sslmode=allow` or `sslmode=prefer`, or `ssl=false`, because those turn TLS off or make it optional; the error names the variable, never its value. Under `local` and `memory` nothing changes. The check is a helper in `packages/db` (`connectionConfigFor(runtime, url)`), so the migration entry point of WP-606 can use it too.

## Acceptance criteria
Each security case is a test written first: it fails on main and passes after the change.
- [ ] AC1 A request with a revoked key, and one with a well-formed key whose id has no row, answer `UNAUTHENTICATED` and call neither hash function (spy) (R-05, REQ-API-003).
- [ ] AC2 A key created after the change is stored as `sha256$...`, authenticates, and its verification calls no scrypt function (spy). A wrong key with a valid id answers `UNAUTHENTICATED` (REQ-SEC-005).
- [ ] AC3 A key whose stored hash is an old `scrypt$` value still authenticates through the async `crypto.scrypt`, and `scryptSync` is not called anywhere in `packages/db/src` or `apps/api/src` (spy and a source check) (R-05).
- [ ] AC4 `verifyApiKey` returns `false` for an unknown prefix, a truncated hash and an empty salt, and never throws.
- [ ] AC5 Reading `tree` on a document as an operator writes one `artifact.view` audit entry with no payload content. Reading it twice in one request writes one entry; a file returns `null` and writes none. A viewer is still `FORBIDDEN` (R-07, REQ-SEC-008, REQ-SEC-009, role matrix).
- [ ] AC6 Under `SPUR_RUNTIME=aws`, `buildApi` passes `ssl: true` to the database client, and a URL with `sslmode=disable` (and each other value listed above) stops start-up with `CONFIG_INVALID` whose message does not contain the URL (R-08, REQ-SEC-004).
- [ ] AC7 Under `local` and `memory`, the database client config is unchanged and the existing API tests pass (WP-501 minimum: REQ-API-002 to 007).

## Test plan
- Unit tests in `packages/db` for the hash formats and the connection helper; `apps/api` auth tests with spies; a GraphQL test for the audit entry. Timing is proved by spies, not by clock measurements, so the tests do not depend on machine load.
- Test names carry the ids, for example `R-05 REQ-API-003 a revoked key is refused before any hash`.

## Out of scope
- Re-hashing stored `scrypt$` keys: nothing is deployed, and old hashes keep working.
- A cache of verified keys: not needed once the hash is fast.
- TLS for other database clients than the API's; the migration Lambda is WP-606, which can call the helper.
- A spec note that only downloads are audited: the fix audits trees instead, which matches the role matrix wording "view trees".

## Size
About 400 to 600 changed lines with tests.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
