# WP-707: The `database` channel with PostgreSQL: read rows as a JSON document, write rows
Phase: P7 · Packages: packages/channels (new `src/database/` with a driver seam and the `pg` dialect), apps/worker (`src/aws.ts` and `src/local/channels.ts` registration), apps/api (`channel-registry.ts` registration), docker-compose (a `partnerdb` database and role for the twin, if the existing Postgres service is reused), packages/test-fixtures · Depends on: WP-401, WP-413, WP-414, WP-531, WP-604b, WP-310b
Requirements: section 11 (`database` row; REQ-CH-002, REQ-CH-004, REQ-CH-005, REQ-CH-007, REQ-CH-011, REQ-CH-013); REQ-SEC-003, REQ-SEC-004, REQ-SEC-012; NFR-06; section 2 (`database` in v1.1); Q-745
Start condition: Q-745 is answered. A builder that finds this unmet reports BLOCKED and stops; the factory's status script reads only WP ids, so it may list this package as ready.

## Goal
Channels of type `database` read rows from a partner's PostgreSQL database as one JSON document per
poll and write the rows of an outbound JSON document into a table, as the decided Q-745 describes. The
settings schema (Zod) covers connection, TLS, query, watermark or post-action, and the outbound table,
column map and insert or upsert mode; the password lives in the `SecretStore` (REQ-CH-004). Every
connection goes through the destination policy (REQ-SEC-012) and uses verified TLS under `aws`
(REQ-SEC-004). The post-action or watermark update runs only after the store commits (REQ-CH-002).
The channel is registered in the local, memory and `aws` registries, so polls, deliveries and
`testChannel` (through the channel-test function under `aws`, Q-725) work like the other host
channels. The local twin is a separate database and role in the compose Postgres container, never the
configuration database's own.

## Inputs
- The decided Q-745; `packages/channels/src/types.ts`, `registry.ts`, `poll.ts`, `state.ts`, `test-connection.ts`, `destination/`; the `sftp` adapter as the pattern for a polled host channel; `pg` (already a workspace dependency through the catalog).
- `apps/worker/src/aws.ts` (`buildAwsChannelRegistry`), `apps/worker/src/local/channels.ts`, `apps/api/src/channel-registry.ts`.

## Deliverables
1. `databaseSettingsSchema` (inbound and outbound variants) with strict identifier validation; secret keys `password` and optional `caCert`.
2. A dialect seam (`DatabaseDialect`: connect, run a parameterised select with a row cap, run a parameterised statement, quote identifiers, begin/commit/rollback) with the `pg` dialect; WP-708 adds the others.
3. Inbound adapter: `poll` yields at most one file per poll (`{ "rows": [...] }`, Q-745 point 2), `afterStore` applies the watermark or the `update` post-action; the watermark lives in the channel's poll state.
4. Outbound adapter: `send` parses the JSON document, writes all rows in one transaction (insert or upsert), and maps failures to `CHANNEL_AUTH`, `CHANNEL_UNREACHABLE` or `CHANNEL_REJECTED`.
5. `test` per Q-745 point 7; refused destinations answer as REQ-CH-005 requires.
6. Registration in the three registries; under `aws` the destination policy of `destinationPolicyFor('aws', ...)`.
7. The compose twin database and a seed script used by the integration tests.

## Acceptance criteria
- [ ] AC1 Integration test (compose Postgres twin): a poll with a watermark reads the rows above the last watermark into one JSON file, and the next poll after the store commits reads only newer rows (Q-745 points 1 to 3, REQ-CH-002).
- [ ] AC2 With the `update` post-action, rows are marked only after the store commits; a store failure leaves them unmarked and the next poll reads them again (REQ-CH-002, NFR-08).
- [ ] AC3 A poll that finds more than `maxRows` rows stores `maxRows` and leaves the rest for the next poll; a document that would pass the file size cap stops before the cap (NFR-06).
- [ ] AC4 Outbound: a JSON document of 1,000 rows is written in one transaction; a constraint violation on row 500 writes nothing and ends the delivery attempt with `CHANNEL_REJECTED`; upsert by key columns updates existing rows.
- [ ] AC5 A settings value that is not a valid identifier (table, column) is refused at save with `CONFIG_INVALID` naming the field; statements use parameters only (a test passes a value containing a quote and a semicolon and finds it stored literally).
- [ ] AC6 Under runtime `aws` a host that resolves to a private address is refused with `CHANNEL_UNREACHABLE` before connecting, in poll, send and `testChannel` (REQ-SEC-012, REQ-CH-013); under `local` the twin on loopback is allowed.
- [ ] AC7 Under runtime `aws` a server without TLS, or with a certificate that does not verify, fails with `CHANNEL_AUTH` (REQ-SEC-004).
- [ ] AC8 `testChannel` reports latency and a typed error for a wrong password (`CHANNEL_AUTH`), an unknown table (`CHANNEL_REJECTED`) and an unreachable host (`CHANNEL_UNREACHABLE`) (REQ-CH-005).
- [ ] AC9 The password never appears in logs, errors, the API or bundles (REQ-CH-004, REQ-SEC-003): a test greps captured logs and the settings returned by the API.
- [ ] AC10 The `aws` worker registry and the API registry list `database`; the console's schema-driven channel form renders its settings (existing form tests extended).

## Test plan
Unit tests with a fake dialect for the adapter logic; integration tests against the compose twin; registry tests in apps/worker and apps/api.

## Out of scope
MySQL and SQL Server (WP-708). Holdout scenarios with database twins (needs a holdout format change). CDK changes (channel functions already have NAT egress). Reading from the deployment's own Aurora (always refused).

## Size
About 1,100 to 1,400 changed lines with tests.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
