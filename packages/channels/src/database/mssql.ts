import { connect as netConnect, type Socket } from 'node:net';
import { SpurError } from '@spur/domain';
import sql from 'mssql';
import { ChannelFailure } from '../errors.ts';
import { sessionGuard } from './deadline.ts';
import type {
  DatabaseConnectOptions,
  DatabaseDialect,
  DatabaseRow,
  DatabaseSession,
  DatabaseValue,
} from './dialect.ts';
import { toDatabaseValue } from './dialect.ts';

// The `mssql` dialect on `mssql` (tedious) (WP-708). Values are bound as @p1, @p2, … inputs.
// Rows are capped with TOP around the settings query, so the server cannot run a second
// statement from it; an ORDER BY inside needs OFFSET 0 ROWS, and the wrapper orders by the
// watermark column again (SPEC-Q-950). BIGINT comes back as a string, DECIMAL and NUMERIC up to
// 15 digits and SMALLMONEY as exact decimal strings, dates in UTC (ISO 8601), bit as a boolean.

/** A result column as the driver describes it: type name, precision and scale. */
export interface MssqlColumn {
  /** Lower-case type name: `decimal`, `numeric`, `money`, `int`, … */
  type: string;
  precision?: number | undefined;
  scale?: number | undefined;
}

/** What a streamed query reports: the columns of each result, then its rows. */
export interface MssqlRows {
  columns(columns: Record<string, MssqlColumn>): void;
  row(row: Record<string, unknown>): void;
}

/** The part of the `mssql` driver the dialect uses; tests replace it with a fake connection. */
export interface MssqlConnection {
  /** Runs one statement with inputs @p1…; resolves to the rows it changed. */
  query(text: string, params: readonly DatabaseValue[], rows?: MssqlRows): Promise<number>;
  begin(): Promise<void>;
  commit(): Promise<void>;
  rollback(): Promise<void>;
  close(): Promise<void>;
  /** Ends the connection at once. */
  destroy(): void;
}
export type MssqlConnect = (config: sql.config) => Promise<MssqlConnection>;

/** The `mssql` driver: a pool of one connection and its transaction. */
export const mssqlDriver: MssqlConnect = async (config) => {
  const pool = new sql.ConnectionPool(config);
  // A connection dropped while idle must not crash the process; the next call fails instead.
  pool.on('error', () => undefined);
  try {
    await pool.connect();
  } catch (error) {
    await pool.close().catch(() => undefined);
    throw error;
  }
  let tx: sql.Transaction | undefined;
  return {
    async query(text, params, rows) {
      const request = tx === undefined ? new sql.Request(pool) : new sql.Request(tx);
      for (const [i, value] of params.entries()) request.input(`p${i + 1}`, value);
      if (rows === undefined) {
        const result = await request.query(text);
        return result.rowsAffected.reduce((sum, n) => sum + n, 0);
      }
      request.stream = true;
      return new Promise<number>((resolve, reject) => {
        request.on('recordset', (columns: Record<string, sql.IColumnMetadata[string]>) => {
          const described: Record<string, MssqlColumn> = {};
          for (const [name, c] of Object.entries(columns)) {
            const type = (c.type as { declaration?: unknown } | undefined)?.declaration;
            described[name] = {
              type: typeof type === 'string' ? type : 'unknown',
              precision: c.precision,
              scale: c.scale,
            };
          }
          rows.columns(described);
        });
        request.on('row', (row: Record<string, unknown>) => rows.row(row));
        request.on('error', reject);
        request.on('done', () => resolve(0));
        void request.query(text);
      });
    },
    async begin() {
      tx = new sql.Transaction(pool);
      await tx.begin();
    },
    async commit() {
      await tx?.commit();
      tx = undefined;
    },
    async rollback() {
      const open = tx;
      tx = undefined;
      await open?.rollback();
    },
    close: () => pool.close(),
    destroy: () => void pool.close().catch(() => undefined),
  };
};

const TLS_REQUIRED = () =>
  new SpurError('CHANNEL_AUTH', 'The database server must offer verified TLS', {
    details: { failure: 'tls-required' },
  });

/** Server error numbers by failure class; any other request error is `rejected`. */
const NUMBER_KIND: Record<number, ChannelFailure['kind']> = {
  18456: 'auth', // login failed
  18452: 'auth', // untrusted domain login
  18488: 'auth', // password must be changed
  4060: 'auth', // cannot open the database of the login
  1222: 'timeout', // lock request timeout
};

/** Most significant digits a double holds exactly through a decimal round trip. */
const EXACT_DIGITS = 15;

/**
 * A column value as a document value (Q-745 point 2). The driver reads DECIMAL, NUMERIC and
 * the money types as doubles: up to 15 significant digits that double prints back exactly,
 * so the value becomes its decimal string at the column's scale. A wider DECIMAL or NUMERIC,
 * or MONEY (19 digits), could already have lost digits, so it is refused (SPEC-Q-950).
 */
export function mssqlValue(column: MssqlColumn | undefined, value: unknown): DatabaseValue {
  const type = column?.type;
  if (
    typeof value !== 'number' ||
    !['decimal', 'numeric', 'money', 'smallmoney'].includes(type ?? '')
  ) {
    return toDatabaseValue(value);
  }
  const scale = type === 'money' || type === 'smallmoney' ? 4 : (column?.scale ?? 0);
  const precision = type === 'money' ? 19 : type === 'smallmoney' ? 10 : (column?.precision ?? 38);
  if (precision > EXACT_DIGITS) {
    throw new SpurError(
      'CONFIG_INVALID',
      'A DECIMAL, NUMERIC or MONEY column wider than 15 digits cannot be read exactly; ' +
        'CAST it to VARCHAR in the query',
      { details: { field: 'query' } },
    );
  }
  return value.toFixed(scale);
}

/**
 * The socket factory of every connection (REQ-SEC-012): it connects only to the address and
 * port the destination policy checked. A server-sent routing redirect asks for another host
 * or port; that is refused as a destination failure, so the driver never follows it.
 */
export function mssqlConnector(host: string, port: number) {
  return (target: { host?: string; port?: number } = {}, _lookup?: unknown, signal?: AbortSignal) =>
    new Promise<Socket>((resolve, reject) => {
      if (target.host !== host || target.port !== port) {
        reject(new ChannelFailure('destination'));
        return;
      }
      const socket = netConnect({ host, port });
      const fail = (error: unknown): void => {
        socket.destroy();
        reject(error);
      };
      socket.once('connect', () => {
        socket.off('error', fail);
        signal?.removeEventListener('abort', onAbort);
        resolve(socket);
      });
      socket.once('error', fail);
      const onAbort = (): void => fail(new ChannelFailure('timeout'));
      signal?.addEventListener('abort', onAbort, { once: true });
    });
}

const inner = (error: Error): unknown =>
  (error as { originalError?: unknown }).originalError ?? error.cause;

/** The first error below a socket error with a code of its own: a Node or OpenSSL error. */
function socketCause(error: Error): unknown {
  let at = inner(error);
  for (let i = 0; i < 4 && at instanceof Error; i++) {
    if (at instanceof ChannelFailure) return at;
    const code = (at as { code?: unknown }).code;
    if (typeof code === 'string' && code !== 'ESOCKET') return at;
    at = inner(at);
  }
  return new ChannelFailure('connect');
}

/**
 * An `mssql` failure as a classified failure with a fixed message (REQ-CON-004): failed logins
 * are CHANNEL_AUTH, timeouts and cancels CHANNEL_UNREACHABLE, any other request error (a
 * constraint, an unknown table, a syntax error) CHANNEL_REJECTED. A server that does not
 * negotiate encryption is CHANNEL_AUTH (REQ-SEC-004); a socket error passes its Node or
 * certificate cause on for `toChannelError`. The driver's message is never kept.
 */
export function mssqlFailure(error: unknown): unknown {
  if (!(error instanceof Error) || error instanceof ChannelFailure) return error;
  const { code, number } = error as { code?: unknown; number?: unknown };
  if (code === 'EENCRYPT') return TLS_REQUIRED();
  if (code === 'ELOGIN') return new ChannelFailure('auth');
  if (typeof number === 'number' && Object.hasOwn(NUMBER_KIND, number)) {
    return new ChannelFailure(NUMBER_KIND[number] as ChannelFailure['kind']);
  }
  if (code === 'ETIMEOUT' || code === 'ECANCEL') return new ChannelFailure('timeout');
  if (code === 'EREQUEST' || typeof number === 'number') return new ChannelFailure('rejected');
  if (code === 'ESOCKET') return socketCause(error);
  if (code === 'ECONNCLOSED' || code === 'ENOTOPEN' || code === 'ECLOSE') {
    return new ChannelFailure('reset');
  }
  return error;
}

const quotePart = (part: string): string => `[${part.replaceAll(']', ']]')}]`;

/** The driver configuration: verified TLS against the configured host name (REQ-SEC-004). */
export function mssqlConfig(options: DatabaseConnectOptions): sql.config {
  const tls = options.tls;
  return {
    server: options.host,
    port: options.port,
    database: options.database,
    user: options.user,
    password: options.password,
    connectionTimeout: options.connectTimeoutMs,
    requestTimeout: options.statementTimeoutMs,
    pool: { min: 0, max: 1 },
    options: {
      encrypt: tls !== false,
      trustServerCertificate: false,
      ...(options.servername === undefined ? {} : { serverName: options.servername }),
      // tedious calls it with the target and resolver; its types declare no parameters.
      connector: mssqlConnector(options.host, options.port) as unknown as () => Promise<Socket>,
      cryptoCredentialsDetails: {
        minVersion: 'TLSv1.2',
        ...(tls === false || tls.ca === undefined ? {} : { ca: tls.ca }),
      },
      appName: 'spur',
      useUTC: true,
      // XACT_ABORT ON: any failed statement rolls the whole transaction back.
      abortTransactionOnError: true,
    },
  };
}

function session(conn: MssqlConnection, options: DatabaseConnectOptions): DatabaseSession {
  const guard = sessionGuard(options, () => conn.destroy());
  const run = <T>(start: () => Promise<T>) =>
    guard.run(async () => {
      try {
        return await start();
      } catch (error) {
        throw mssqlFailure(error);
      }
    });
  return {
    select(text, params, { maxRows, accept, orderBy }) {
      if (!Number.isSafeInteger(maxRows) || maxRows < 0) {
        throw new SpurError('INTERNAL', 'The row cap must be a whole number');
      }
      // The newline keeps a trailing `--` comment of the settings query from hiding the `)`.
      // SQL Server keeps an inner ORDER BY only through TOP's own ORDER BY (SPEC-Q-950).
      const order = orderBy === undefined ? '' : ` ORDER BY ${quotePart(orderBy)}`;
      const capped = `SELECT TOP (${maxRows}) * FROM (\n${text}\n) AS spur_rows${order}`;
      return run(async () => {
        const rows: DatabaseRow[] = [];
        let columns: Record<string, MssqlColumn> = {};
        let open = true;
        let failure: unknown;
        await conn.query(capped, params, {
          columns: (described) => {
            columns = described;
          },
          row: (raw) => {
            if (!open) return;
            const row: DatabaseRow = {};
            try {
              for (const [key, value] of Object.entries(raw)) {
                row[key] = mssqlValue(columns[key], value);
              }
            } catch (error) {
              failure = error;
              open = false;
              return;
            }
            if (accept !== undefined && !accept(row)) open = false;
            else if (rows.length < maxRows) rows.push(row);
          },
        });
        if (failure !== undefined) throw failure;
        return rows;
      });
    },
    execute: (text, params) => run(() => conn.query(text, params)),
    // SQL Server has no read-only transaction; the TOP wrapper keeps a read to one SELECT.
    begin: () => run(() => conn.begin()),
    commit: () => run(() => conn.commit()),
    rollback: () => run(() => conn.rollback()),
    close: () => guard.close(() => conn.close()),
  };
}

/** The `mssql` dialect over a driver; `connect` is replaced in tests by a fake connection. */
export function createMssqlDialect(connect: MssqlConnect = mssqlDriver): DatabaseDialect {
  const q = (name: string): string => name.split('.').map(quotePart).join('.');
  return {
    name: 'mssql',
    defaultPort: 1433,
    async connect(options) {
      const ready = sessionGuard(
        { ...options, statementTimeoutMs: options.connectTimeoutMs },
        () => undefined,
      );
      let conn: MssqlConnection;
      try {
        conn = await ready.run(() => connect(mssqlConfig(options)));
      } catch (error) {
        throw mssqlFailure(error);
      }
      return session(conn, options);
    },
    quoteIdentifier: q,
    placeholder: (index) => `@p${index}`,
    insertStatement(table, columns, keyColumns) {
      const params = columns.map((_, i) => `@p${i + 1}`).join(', ');
      const list = columns.map(q).join(', ');
      if (keyColumns === undefined) return `INSERT INTO ${q(table)} (${list}) VALUES (${params})`;
      // One row's upsert: HOLDLOCK keeps a concurrent writer from inserting the same key.
      const keys = new Set(keyColumns);
      const rest = columns.filter((c) => !keys.has(c));
      const on = keyColumns.map((c) => `spur_target.${q(c)} = spur_source.${q(c)}`).join(' AND ');
      const matched =
        rest.length === 0
          ? ''
          : ` WHEN MATCHED THEN UPDATE SET ${rest.map((c) => `${q(c)} = spur_source.${q(c)}`).join(', ')}`;
      const inserted = columns.map((c) => `spur_source.${q(c)}`).join(', ');
      return (
        `MERGE INTO ${q(table)} WITH (HOLDLOCK) AS spur_target ` +
        `USING (VALUES (${params})) AS spur_source (${list}) ON ${on}${matched} ` +
        `WHEN NOT MATCHED THEN INSERT (${list}) VALUES (${inserted});`
      );
    },
  };
}

export const mssqlDialect: DatabaseDialect = createMssqlDialect();
