import { connect as netConnect } from 'node:net';
import { SpurError } from '@spur/domain';
import mysql from 'mysql2';
import { ChannelFailure } from '../errors.ts';
import { sessionGuard } from './deadline.ts';
import {
  type DatabaseConnectOptions,
  type DatabaseDialect,
  type DatabaseRow,
  type DatabaseSession,
  toDatabaseValue,
} from './dialect.ts';

// The `mysql` dialect on `mysql2` (WP-708). Every statement is a server-side prepared statement
// (`execute`), which the server runs as exactly one statement whatever the settings scanner
// thought (Q-745 point 5). BIGINT and DECIMAL come back as strings (no precision lost), DATE as
// `YYYY-MM-DD`, DATETIME as ISO 8601 without an offset and TIMESTAMP in UTC with `+00:00`, as
// the `pg` dialect does. The session runs in UTC with NO_BACKSLASH_ESCAPES, so string literals
// read as the scanner reads them.

const TLS_REQUIRED = () =>
  new SpurError('CHANNEL_AUTH', 'The database server must offer verified TLS', {
    details: { failure: 'tls-required' },
  });

/** Server error numbers by failure class; any other server error is `rejected`. */
const ERRNO_KIND: Record<number, ChannelFailure['kind']> = {
  1044: 'auth', // ER_DBACCESS_DENIED_ERROR
  1045: 'auth', // ER_ACCESS_DENIED_ERROR
  1251: 'auth', // ER_NOT_SUPPORTED_AUTH_MODE
  1698: 'auth', // ER_ACCESS_DENIED_NO_PASSWORD_ERROR
  1862: 'auth', // ER_MUST_CHANGE_PASSWORD_LOGIN
  1040: 'connect', // ER_CON_COUNT_ERROR
  1203: 'connect', // ER_TOO_MANY_USER_CONNECTIONS
  1226: 'connect', // ER_USER_LIMIT_REACHED
  1053: 'reset', // ER_SERVER_SHUTDOWN
  1205: 'timeout', // ER_LOCK_WAIT_TIMEOUT
  1317: 'timeout', // ER_QUERY_INTERRUPTED
  3024: 'timeout', // ER_QUERY_TIMEOUT (MAX_EXECUTION_TIME)
};

/**
 * A `mysql2` failure as a classified failure with a fixed message (REQ-CON-004): server errors
 * by number, any other server error (a constraint, an unknown table, a syntax error) as
 * CHANNEL_REJECTED. A server without TLS when TLS is asked for, or one that requires TLS when
 * it is off, or a failed TLS handshake, is CHANNEL_AUTH (REQ-SEC-004). Node network and certificate errors pass through
 * for `toChannelError`. The driver's message, which can quote row values, is never kept.
 */
export function mysqlFailure(error: unknown): unknown {
  if (!(error instanceof Error) || error instanceof ChannelFailure) return error;
  const { code, errno, sqlState } = error as {
    code?: unknown;
    errno?: unknown;
    sqlState?: unknown;
  };
  if (code === 'HANDSHAKE_NO_SSL_SUPPORT' || errno === 3159) return TLS_REQUIRED();
  if (typeof sqlState === 'string' && typeof errno === 'number') {
    return new ChannelFailure(ERRNO_KIND[errno] ?? 'rejected');
  }
  // mysql2 replaces the TLS error's own code: a failed certificate check or handshake.
  if (code === 'HANDSHAKE_SSL_ERROR') return new ChannelFailure('certificate');
  if (code === 'PROTOCOL_SEQUENCE_TIMEOUT') return new ChannelFailure('timeout');
  if (typeof code === 'string' && code.startsWith('PROTOCOL_')) return new ChannelFailure('reset');
  return error;
}

const quotePart = (part: string): string => `\`${part.replaceAll('`', '``')}\``;
const TIMESTAMP = 7;
const DATETIME = 12;

/** A DATETIME or TIMESTAMP text as ISO 8601; TIMESTAMP is read in the session's UTC. */
function isoDate(text: string, utc: boolean): string {
  if (!/^\d{4}-\d\d-\d\d \d/.test(text)) return text;
  return `${text.replace(' ', 'T')}${utc ? '+00:00' : ''}`;
}

/**
 * The settings query capped on the server: at most `maxRows` rows (LIMIT) and, on MySQL, at
 * most `statementMs` of execution (the hint is a plain comment to MariaDB). The newline keeps
 * a trailing comment of the settings query from hiding the `)`.
 */
export function mysqlCappedSelect(sql: string, maxRows: number, statementMs: number): string {
  return (
    `SELECT /*+ MAX_EXECUTION_TIME(${Math.ceil(statementMs)}) */ * FROM (\n${sql}\n) AS spur_rows ` +
    `LIMIT ${maxRows}`
  );
}

/**
 * The `mysql2` connection options. The configured name is the TLS server name and the name the
 * certificate must carry (`verifyIdentity`); the socket goes to the checked address
 * (REQ-SEC-012), so the name is never resolved again.
 */
export function mysqlConnectionOptions(options: DatabaseConnectOptions): mysql.ConnectionOptions {
  return {
    host: options.servername ?? options.host,
    port: options.port,
    stream: () => netConnect({ host: options.host, port: options.port }).setNoDelay(true),
    database: options.database,
    user: options.user,
    password: options.password,
    ...(options.tls === false
      ? {}
      : {
          ssl: {
            rejectUnauthorized: true,
            verifyIdentity: true,
            minVersion: 'TLSv1.2',
            ...(options.tls.ca === undefined ? {} : { ca: options.tls.ca }),
          },
        }),
    connectTimeout: options.connectTimeoutMs,
    multipleStatements: false,
    noBackslashEscapes: true,
    supportBigNumbers: true,
    bigNumberStrings: true,
    dateStrings: true,
    timezone: 'Z',
    charset: 'utf8mb4',
  };
}

type Callback<T> = (error: Error | null, value?: T) => void;

function session(conn: mysql.Connection, options: DatabaseConnectOptions): DatabaseSession {
  const guard = sessionGuard(options, () => conn.destroy());
  const call = <T>(start: (done: Callback<T>) => void) =>
    guard.run(
      () =>
        new Promise<T>((resolve, reject) => {
          start((error, value) => (error ? reject(mysqlFailure(error)) : resolve(value as T)));
        }),
    );
  const plain = (sql: string) => call<unknown>((done) => conn.query(sql, (e) => done(e)));
  return {
    select(sql, params, { maxRows, accept }) {
      if (!Number.isSafeInteger(maxRows) || maxRows < 0) {
        throw new SpurError('INTERNAL', 'The row cap must be a whole number');
      }
      const text = mysqlCappedSelect(sql, maxRows, options.statementTimeoutMs);
      return guard.run(
        () =>
          new Promise<DatabaseRow[]>((resolve, reject) => {
            const rows: DatabaseRow[] = [];
            const dates = new Map<string, boolean>();
            let open = true;
            const command = conn.execute(text, [...params]);
            command.on('fields', (fields: { name: string; columnType?: number }[]) => {
              for (const f of fields) {
                if (f.columnType === TIMESTAMP || f.columnType === DATETIME) {
                  dates.set(f.name, f.columnType === TIMESTAMP);
                }
              }
            });
            command.on('result', (raw: Record<string, unknown>) => {
              if (!open) return;
              const row: DatabaseRow = {};
              for (const [key, value] of Object.entries(raw)) {
                const utc = dates.get(key);
                row[key] =
                  utc !== undefined && typeof value === 'string'
                    ? isoDate(value, utc)
                    : toDatabaseValue(value);
              }
              if (accept !== undefined && !accept(row)) open = false;
              else if (rows.length < maxRows) rows.push(row);
            });
            command.on('error', (error: Error) => reject(mysqlFailure(error)));
            command.on('end', () => resolve(rows));
          }),
      );
    },
    async execute(sql, params) {
      const result = await call<{ affectedRows?: number }>((done) =>
        conn.execute(sql, [...params], (e, r) => done(e, r as { affectedRows?: number })),
      );
      return result.affectedRows ?? 0;
    },
    async begin(opts) {
      await plain(opts?.readOnly === true ? 'START TRANSACTION READ ONLY' : 'START TRANSACTION');
    },
    async commit() {
      await plain('COMMIT');
    },
    async rollback() {
      await plain('ROLLBACK');
    },
    async close() {
      await guard.close(() => new Promise<void>((resolve) => conn.end(() => resolve())));
    },
  };
}

export const mysqlDialect: DatabaseDialect = {
  name: 'mysql',
  defaultPort: 3306,
  async connect(options) {
    const conn = mysql.createConnection(mysqlConnectionOptions(options));
    // A connection dropped while idle must not crash the process; the next call fails instead.
    conn.on('error', () => undefined);
    const ready = sessionGuard({ ...options, statementTimeoutMs: options.connectTimeoutMs }, () =>
      conn.destroy(),
    );
    try {
      await ready.run(
        () =>
          new Promise<void>((resolve, reject) => {
            conn.connect((error) => (error ? reject(mysqlFailure(error)) : resolve()));
          }),
      );
      const lockWaitSeconds = Math.max(1, Math.ceil(options.statementTimeoutMs / 1000));
      await ready.run(
        () =>
          new Promise<void>((resolve, reject) => {
            conn.execute(
              "SET SESSION time_zone = '+00:00', innodb_lock_wait_timeout = CAST(? AS UNSIGNED), " +
                "sql_mode = CONCAT_WS(',', NULLIF(@@SESSION.sql_mode, ''), 'NO_BACKSLASH_ESCAPES')",
              [lockWaitSeconds],
              (error) => (error ? reject(mysqlFailure(error)) : resolve()),
            );
          }),
      );
    } catch (error) {
      conn.destroy();
      throw error;
    }
    return session(conn, options);
  },
  quoteIdentifier: (name) => name.split('.').map(quotePart).join('.'),
  placeholder: () => '?',
  insertStatement(table, columns, keyColumns) {
    const q = mysqlDialect.quoteIdentifier;
    const values = columns.map(() => '?').join(', ');
    const insert = `INSERT INTO ${q(table)} (${columns.map(q).join(', ')}) VALUES (${values})`;
    if (keyColumns === undefined) return insert;
    const keys = new Set(keyColumns);
    const rest = columns.filter((c) => !keys.has(c));
    // With nothing but key columns, a matched row is left as it is.
    const set =
      rest.length === 0
        ? keyColumns.map((c) => `${q(c)} = ${q(c)}`).join(', ')
        : rest.map((c) => `${q(c)} = VALUES(${q(c)})`).join(', ');
    return `${insert} ON DUPLICATE KEY UPDATE ${set}`;
  },
};
