# @spur/channels

Channel framework and adapters of section 11. This file covers the `database` channel's
dialects and how to test them.

## `database` dialects

The `dialect` setting picks the driver: `postgres` (default, `pg`), `mysql` (`mysql2`) or
`mssql` (`mssql`). Any other value is refused at save with `CONFIG_INVALID`. Every dialect:

- connects only to an address the destination policy allows (REQ-SEC-012), and verifies TLS
  against the configured host name and the optional pinned `caCert` (REQ-SEC-004);
- binds every value as a parameter; settings statements use `:name` parameters only;
- caps a read at `maxRows` rows on the server and stops the document before the file size cap.

| Dialect | Default port | Row cap | Upsert |
| --- | --- | --- | --- |
| `postgres` | 5432 | `LIMIT` | `INSERT … ON CONFLICT … DO UPDATE` |
| `mysql` | 3306 | `LIMIT`, `MAX_EXECUTION_TIME` | `INSERT … ON DUPLICATE KEY UPDATE` |
| `mssql` | 1433 | `TOP` | `MERGE … WITH (HOLDLOCK)` |

Dialect notes:

- `mysql` runs each statement as a server-side prepared statement, so a statement is always
  one statement. The session runs in UTC with `NO_BACKSLASH_ESCAPES`. Upsert matches on any
  unique key of the table, not only `keyColumns`.
- `mssql` wraps the inbound query as `SELECT TOP (n) * FROM (…)`, so an `ORDER BY` in it needs
  `OFFSET 0 ROWS` (`… ORDER BY id OFFSET 0 ROWS`); with a watermark column the wrapper orders
  by it as well. SQL Server has no read-only transaction. An `update` statement may not
  contain a second statement's keyword outside parentheses; quote a column named like one
  (`"end"`). A letter glued to a number (`1e1x`) is refused. DECIMAL and NUMERIC up to 15
  digits and SMALLMONEY come back as exact strings; wider ones and MONEY need
  `CAST(… AS VARCHAR)` in the query. The driver never follows a server's routing redirect to
  another host. See Q-950.

## Tests

- `pnpm test`: unit tests. The adapter suite (`test/database-suite.ts`) runs for `mssql`
  against a recorded fake connection (`test/mssql-fake.ts`).
- `pnpm test:int`: integration tests against the twins with Testcontainers, including the
  adapter suite against the MySQL twin (`docker/compose.yaml`, service `mysql`, profile
  `integration`).
- `pnpm test:mssql`: opt-in, run by a person. It starts Microsoft's official SQL Server image
  (`mcr.microsoft.com/mssql/server:2022-latest`, or `SPUR_MSSQL_IMAGE`) with Testcontainers
  and runs the adapter suite against it. Running it accepts Microsoft's licence for that image
  (`ACCEPT_EULA=Y`). It needs about 2 GB of memory for the container. With Podman, set
  `DOCKER_HOST` to the Podman socket and `TESTCONTAINERS_RYUK_DISABLED=true`.
