// The dialect seam of the `database` channel (WP-707 deliverable 2): what the adapters need
// from a database driver. The dialects are in pg.ts, mysql.ts and mssql.ts (WP-708).

export const DATABASE_DIALECTS = ['postgres', 'mysql', 'mssql'] as const;
export type DatabaseDialectName = (typeof DATABASE_DIALECTS)[number];

/** A column value as the JSON document carries it (Q-745 point 2). */
export type DatabaseValue = string | number | boolean | null;
export type DatabaseRow = Record<string, DatabaseValue>;

/** Where and how a session connects. Never logged: it holds the password. */
export interface DatabaseConnectOptions {
  /** The checked address under an enforced destination policy, else the configured host. */
  host: string;
  /** The configured host for TLS SNI and certificate checks; undefined for an IP literal. */
  servername: string | undefined;
  port: number;
  database: string;
  user: string;
  password: string;
  /** False: no TLS (local twins only). Otherwise verified TLS, against `ca` when given. */
  tls: false | { ca?: string };
  connectTimeoutMs: number;
  /** The server's limit per statement; the client gives up a little after it (NFR-08). */
  statementTimeoutMs: number;
  /** The poll's or send's stop signal: an abort ends the session's pending call. */
  signal?: AbortSignal;
}

export interface SelectOptions {
  /** Most rows read; 0 runs the query for its columns only (the connection test). */
  maxRows: number;
  /**
   * Called for each row in order; returning false ends the result there and the remaining
   * rows are dropped without being kept, so a capped document stays in memory bounds.
   */
  accept?(row: DatabaseRow): boolean;
  /**
   * The watermark column, when the read has one: a dialect whose row cap can lose the query's
   * own order (SQL Server's TOP over a derived table) orders the capped rows by it again.
   */
  orderBy?: string;
}

/**
 * One connection. Methods fail with a `ChannelFailure` or a catalogue `SpurError` with a fixed
 * message, never the driver's text, which can carry values or credentials.
 */
export interface DatabaseSession {
  /** Runs a parameterised SELECT with a row cap. */
  select(
    sql: string,
    params: readonly DatabaseValue[],
    options: SelectOptions,
  ): Promise<DatabaseRow[]>;
  /** Runs a parameterised statement; resolves to the number of rows it changed. */
  execute(sql: string, params: readonly DatabaseValue[]): Promise<number>;
  begin(options?: { readOnly?: boolean }): Promise<void>;
  commit(): Promise<void>;
  rollback(): Promise<void>;
  close(): Promise<void>;
}

export interface DatabaseDialect {
  name: DatabaseDialectName;
  defaultPort: number;
  connect(options: DatabaseConnectOptions): Promise<DatabaseSession>;
  /** Quotes a validated identifier; a dotted `schema.table` is quoted part by part. */
  quoteIdentifier(name: string): string;
  /** The placeholder of the 1-based parameter `index`. */
  placeholder(index: number): string;
  /** One row's INSERT, or an upsert on `keyColumns` when given. */
  insertStatement(
    table: string,
    columns: readonly string[],
    keyColumns?: readonly string[],
  ): string;
}

/**
 * A driver value as a document value (Q-745 point 2): strings, finite numbers, booleans and
 * null as they are; big integers, non-finite numbers and dates as strings (dates in ISO 8601);
 * bytes as base64; anything else as its JSON text.
 */
export function toDatabaseValue(value: unknown): DatabaseValue {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : String(value);
  if (typeof value === 'bigint') return value.toString();
  if (value instanceof Date) return value.toISOString();
  if (Buffer.isBuffer(value)) return value.toString('base64');
  return JSON.stringify(value);
}
