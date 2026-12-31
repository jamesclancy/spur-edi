# Databases

## database {#database}

Inbound and outbound. Use `database` when a partner, or one of your own systems, shares a table
rather than files: Spur reads rows into a JSON document, or writes the rows of a JSON document
into a table. PostgreSQL, MySQL and SQL Server are supported (`dialect`). Settings:
[inbound](../reference/channels/database.md#database-in),
[outbound](../reference/channels/database.md#database-out),
[secrets](../reference/channels/database.md#database-secrets).

### The document

Both directions use one shape: an object with a `rows` array, one object per row, keyed by column
name, with strings, numbers, booleans and nulls as values.

```json
{ "rows": [{ "order_no": "PO-1001", "amount": "120.50", "quantity": 3, "rush": false }] }
```

A mapping turns this document into EDI, or EDI into it, like any other JSON document.

### Reads

Each poll runs [`query`](../reference/channels/database.md#database-in-query), one `SELECT`
without a `;`, in a read-only transaction, and stores at most one file of at most `maxRows` rows
(default 10,000). Two ways keep a row from being read twice:

- Watermark (post-action `none`, the default): the query uses `:watermark`, its only parameter,
  and `watermarkColumn` names the result column whose highest value is kept after the file is
  stored and passed in on the next poll. `initialWatermark` is the value before the first file.
  Order the query by the watermark column, so that a poll capped by `maxRows` ends on a whole
  value.
- Update (post-action `update`): after the file is stored, the `update` statement runs once for
  each row read, in one transaction, with `:name` parameters taken from the row's columns.

Either way nothing changes before the file is stored; if the store fails, the same rows come again
on the next poll.

```json database in
{
  "dialect": "postgres",
  "host": "db.partner.example",
  "database": "erp",
  "user": "spur_reader",
  "query": "SELECT id, order_no, amount, quantity FROM orders_out WHERE id > :watermark ORDER BY id",
  "watermarkColumn": "id",
  "initialWatermark": "0"
}
```

### Writes

Each file is one rows document, written to [`table`](../reference/channels/database.md#database-out-table)
(or `schema.table`) in one transaction: any failure rolls the whole file back. `mode` is `insert`
(the default) or `upsert`, which updates the row with the same `keyColumns` or adds it. `columns`
maps JSON fields to table columns; without it each row's own keys are the column names. A file
that is not a rows document this table accepts fails with `CHANNEL_REJECTED`.

```json database out
{
  "dialect": "mysql",
  "host": "db.partner.example",
  "database": "orders",
  "user": "spur_writer",
  "table": "orders_in",
  "mode": "upsert",
  "keyColumns": ["order_no"]
}
```

### Secrets

An Admin sets `password`, and optionally `caCert`, a PEM CA certificate trusted for the server's
TLS certificate.

### Local twin

The local twin is the `partnerdb` database on the PostgreSQL server of the Compose stack
(`localhost` port 5432, user `partner`, password `dev-only-partnerdb`), seeded with an
`orders_out` table to read and an `orders_in` table to write. A MySQL twin with the same tables
starts with the `integration` Compose profile on port 3306. Under runtime `local`, `tls` may be
turned off for the twins.

```json database in
{
  "host": "localhost",
  "database": "partnerdb",
  "user": "partner",
  "tls": false,
  "query": "SELECT id, order_no, amount FROM orders_out WHERE NOT exported",
  "postAction": "update",
  "update": "UPDATE orders_out SET exported = true WHERE id = :id"
}
```

### Under runtime aws

Verified TLS is required: `tls: false` is refused. `host` is a host name or address, never a URL,
and the destination policy applies, so the database must be reachable at a public address (or on
a network the operator allows). The connection leaves through the NAT gateways.
