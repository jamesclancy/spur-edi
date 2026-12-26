# WP-708: `database` channel dialects for MySQL and SQL Server
Phase: P7 · Packages: packages/channels (`src/database/` dialects `mysql` and `mssql`, `mysql2` and `mssql` dependencies), docker-compose (a MySQL-compatible test service in the integration profile), packages/test-fixtures · Depends on: WP-707
Requirements: section 11 (`database` row: mysql2, mssql drivers); REQ-CH-005, REQ-SEC-004, REQ-SEC-012; Q-746
Start condition: Q-746 is answered. A builder that finds this unmet reports BLOCKED and stops; the factory's status script reads only WP ids, so it may list this package as ready.

## Goal
The `database` channel's `dialect` setting accepts `mysql` and `mssql` besides `postgres`. Each dialect
implements WP-707's seam with its driver (identifier quoting, row caps, upsert, transactions, TLS
verification), and the adapter tests of WP-707 run against each dialect. MySQL is tested against a
container in the integration lane; SQL Server against a recorded fake in CI plus an opt-in
integration test a human runs, as the decided Q-746 says.

## Inputs
- The decided Q-746; WP-707's `DatabaseDialect` seam and its shared adapter test suite.

## Deliverables
1. `mysql` dialect on `mysql2`: quoting with backticks, `LIMIT`, upsert as `INSERT ... ON DUPLICATE KEY UPDATE`, TLS with verification.
2. `mssql` dialect on `mssql`: quoting with brackets, `TOP`/`OFFSET FETCH`, upsert as `MERGE`, `encrypt: true` with certificate verification under `aws`.
3. The shared adapter suite parameterised by dialect; an opt-in `pnpm test:mssql` against the official image.
4. Both dependencies in `packages/channels` only; license and osv gates pass.

## Acceptance criteria
- [ ] AC1 The WP-707 adapter suite (watermark poll, post-action after commit, row cap, one-transaction write, upsert, identifier refusal) passes against the MySQL container.
- [ ] AC2 The same suite passes for `mssql` against the recorded fake connection in CI; the opt-in command runs it against a real server and is documented in the package README.
- [ ] AC3 Under `aws` each dialect refuses a connection without verified TLS with `CHANNEL_AUTH` (REQ-SEC-004).
- [ ] AC4 A destination that resolves to a private address is refused for both dialects (REQ-SEC-012).
- [ ] AC5 `mysql2` and `mssql` pass the license gate and osv-scanner and are declared only by `packages/channels`.
- [ ] AC6 Saving a channel with an unknown `dialect` answers `CONFIG_INVALID`.

## Test plan
Parameterised integration suite; unit tests per dialect for quoting and statement building.

## Out of scope
Other databases. Stored procedures. Bulk-load protocols.

## Size
About 700 to 1,000 changed lines with tests.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
