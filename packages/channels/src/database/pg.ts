import { SpurError } from '@spur/domain';
import pg from 'pg';
import { ChannelFailure, type ChannelFailureKind } from '../errors.ts';
import { sessionGuard } from './deadline.ts';
import {
  type DatabaseConnectOptions,
  type DatabaseDialect,
  type DatabaseRow,
  type DatabaseSession,
  type DatabaseValue,
  toDatabaseValue,
} from './dialect.ts';

// The `pg` dialect (WP-707). Values come back in text form and are turned into document values
// here (Q-745 point 2): integers up to int4 and floats as numbers, booleans as booleans, int8
// and numeric as strings (no precision lost), timestamps as ISO 8601 in UTC, everything else as
// PostgreSQL prints it. The session runs in UTC with ISO dates.

const asFloat = (text: string): DatabaseValue => {
  const n = Number(text);
  return Number.isFinite(n) ? n : text;
};
// `2026-06-01 08:00:00.123+00` → `2026-06-01T08:00:00.123+00:00`; `infinity` stays as it is.
const asTimestamp = (text: string): DatabaseValue =>
  /^\d{4,}-\d\d-\d\d \d/.test(text) ? text.replace(' ', 'T').replace(/([+-]\d\d)$/, '$1:00') : text;

/** Text parsers by type OID; every other type stays a string. */
const PARSERS: Record<number, (text: string) => DatabaseValue> = {
  16: (text) => text === 't', // bool
  21: Number, // int2
  23: Number, // int4
  26: Number, // oid
  700: asFloat, // float4
  701: asFloat, // float8
  1114: asTimestamp, // timestamp
  1184: asTimestamp, // timestamptz
};
const asText = (text: string): DatabaseValue => text;
const types = {
  getTypeParser: (oid: number) => PARSERS[oid] ?? asText,
} as unknown as pg.CustomTypesConfig; // pg's overloads also cover the binary format, unused here.

/** SQLSTATE class (first two characters) to failure class; any other SQLSTATE is `rejected`. */
const SQLSTATE_CLASS: Record<string, ChannelFailureKind> = {
  '28': 'auth', // invalid authorization specification, invalid password
  '08': 'connect', // connection exception
  '53': 'connect', // insufficient resources, too many connections
  '57': 'reset', // operator intervention, shutdown
  '58': 'connect', // system error
};

const TLS_REQUIRED = () =>
  new SpurError('CHANNEL_AUTH', 'The database server must offer verified TLS', {
    details: { failure: 'tls-required' },
  });

/**
 * A `pg` failure as a classified failure with a fixed message (REQ-CON-004): SQLSTATE class 28
 * is CHANNEL_AUTH, 57014 (statement timeout) a timeout, classes 08, 53, 57 and 58 unreachable,
 * any other SQLSTATE CHANNEL_REJECTED (a constraint, an unknown table or column, a syntax error).
 * A server without TLS when TLS is asked for is CHANNEL_AUTH (REQ-SEC-004). Node network and
 * certificate errors pass through for `toChannelError`. The driver's message, which can quote
 * row values, is never kept.
 */
export function pgFailure(error: unknown): unknown {
  if (!(error instanceof Error) || error instanceof ChannelFailure) return error;
  const code = (error as { code?: unknown }).code;
  if (typeof code === 'string' && /^[0-9A-DF-Z][0-9A-Z]{4}$/.test(code)) {
    if (code === '57014') return new ChannelFailure('timeout');
    return new ChannelFailure(SQLSTATE_CLASS[code.slice(0, 2)] ?? 'rejected');
  }
  if (typeof code === 'string') return error;
  if (error.message === 'The server does not support SSL connections') return TLS_REQUIRED();
  if (/timeout/i.test(error.message)) return new ChannelFailure('timeout');
  if (/^Connection terminated/.test(error.message)) return new ChannelFailure('reset');
  return error;
}

const quotePart = (part: string): string => `"${part.replaceAll('"', '""')}"`;

// Every statement uses the extended protocol, which the server runs as exactly one statement
// ("cannot insert multiple commands into a prepared statement"), whatever the settings
// scanner thought (Q-745 point 5). pg's types do not list `queryMode`.
const extended = (text: string, values: readonly DatabaseValue[]) =>
  ({ text, values: [...values], queryMode: 'extended' }) as pg.QueryConfig;

function session(client: pg.Client, options: DatabaseConnectOptions): DatabaseSession {
  // Ends the connection at once: a server that stopped answering never sends the replies a
  // clean end waits for. The pending query then fails and the session is unusable.
  const guard = sessionGuard(options, () => {
    const stream = (client as unknown as { connection?: { stream?: { destroy(): void } } })
      .connection?.stream;
    stream?.destroy();
  });
  const bounded = guard.run;

  const run = (sql: string, params: readonly DatabaseValue[] = []) =>
    bounded(async () => {
      try {
        return await client.query(extended(sql, params));
      } catch (error) {
        throw pgFailure(error);
      }
    });

  return {
    select(sql, params, { maxRows, accept }) {
      if (!Number.isSafeInteger(maxRows) || maxRows < 0) {
        throw new SpurError('INTERNAL', 'The row cap must be a whole number');
      }
      // The newline keeps a trailing `--` comment of the settings query from hiding the `)`.
      const text = `SELECT * FROM (\n${sql}\n) AS spur_rows LIMIT ${maxRows}`;
      return bounded(
        () =>
          new Promise<DatabaseRow[]>((resolve, reject) => {
            const rows: DatabaseRow[] = [];
            let open = true;
            const query = new pg.Query<Record<string, unknown>>(extended(text, params));
            query.on('row', (raw: Record<string, unknown>) => {
              if (!open) return;
              const row: DatabaseRow = {};
              for (const [key, value] of Object.entries(raw)) row[key] = toDatabaseValue(value);
              if (accept !== undefined && !accept(row)) open = false;
              else rows.push(row);
            });
            query.on('error', (error: unknown) => reject(pgFailure(error)));
            query.on('end', () => resolve(rows));
            client.query(query);
          }),
      );
    },
    async execute(sql, params) {
      return (await run(sql, params)).rowCount ?? 0;
    },
    async begin(opts) {
      await run(opts?.readOnly === true ? 'BEGIN TRANSACTION READ ONLY' : 'BEGIN');
    },
    async commit() {
      await run('COMMIT');
    },
    async rollback() {
      await run('ROLLBACK');
    },
    async close() {
      await guard.close(() => client.end());
    },
  };
}

export const pgDialect: DatabaseDialect = {
  name: 'postgres',
  defaultPort: 5432,
  async connect(options) {
    const client = new pg.Client({
      host: options.host,
      port: options.port,
      database: options.database,
      user: options.user,
      password: options.password,
      ssl:
        options.tls === false
          ? false
          : {
              rejectUnauthorized: true,
              minVersion: 'TLSv1.2',
              ...(options.servername === undefined ? {} : { servername: options.servername }),
              ...(options.tls.ca === undefined ? {} : { ca: options.tls.ca }),
            },
      connectionTimeoutMillis: options.connectTimeoutMs,
      // Server-side only: pg's client `query_timeout` replaces a submitted query's events with
      // a callback, which would hide the row stream's error and end.
      statement_timeout: options.statementTimeoutMs,
      application_name: 'spur',
      keepAlive: true,
      options: '-c TimeZone=UTC -c DateStyle=ISO',
      types,
    });
    // A connection dropped while idle must not crash the process; the next call fails instead.
    client.on('error', () => undefined);
    try {
      await client.connect();
    } catch (error) {
      await client.end().catch(() => undefined);
      throw pgFailure(error);
    }
    return session(client, options);
  },
  quoteIdentifier: (name) => name.split('.').map(quotePart).join('.'),
  placeholder: (index) => `$${index}`,
  insertStatement(table, columns, keyColumns) {
    const q = pgDialect.quoteIdentifier;
    const values = columns.map((_, i) => `$${i + 1}`).join(', ');
    const insert = `INSERT INTO ${q(table)} (${columns.map(q).join(', ')}) VALUES (${values})`;
    if (keyColumns === undefined) return insert;
    const keys = new Set(keyColumns);
    const rest = columns.filter((c) => !keys.has(c));
    const conflict = `ON CONFLICT (${keyColumns.map(q).join(', ')})`;
    if (rest.length === 0) return `${insert} ${conflict} DO NOTHING`;
    const set = rest.map((c) => `${q(c)} = EXCLUDED.${q(c)}`).join(', ');
    return `${insert} ${conflict} DO UPDATE SET ${set}`;
  },
};
