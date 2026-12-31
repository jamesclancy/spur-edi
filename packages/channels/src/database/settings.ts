import { z } from 'zod';
import { commonOutboundShape, inboundSettingsSchema } from '../common-settings.ts';
import type { SecretField } from '../types.ts';
import { DATABASE_DIALECTS, type DatabaseDialectName } from './dialect.ts';
import { scanSql } from './sql.ts';

// Section 11 `database` row (v1.1), Q-745: connection, TLS, the inbound query with a watermark
// or an `update` post-action, and the outbound table, column map and insert or upsert mode.
// The password and an optional CA certificate are SecretStore fields (REQ-CH-004).

export const DATABASE_DEFAULTS = {
  connectTimeoutMs: 20_000,
  statementTimeoutMs: 30_000,
  maxRows: 10_000,
} as const;

const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]{0,62}$/;
const IDENTIFIER_MESSAGE = 'Expected an identifier: a letter or _, then letters, digits or _';

/** A column name: strict, so quoting it can never change the statement (Q-745 point 5). */
export const databaseIdentifierSchema = z.string().regex(IDENTIFIER, IDENTIFIER_MESSAGE);

/** A table, optionally schema-qualified (`schema.table`), each part a strict identifier. */
export const databaseTableSchema = z
  .string()
  .regex(/^[A-Za-z_][A-Za-z0-9_]{0,62}(?:\.[A-Za-z_][A-Za-z0-9_]{0,62})?$/, IDENTIFIER_MESSAGE);

/**
 * A host name or an IP address, never a URL: a `postgres://user:password@host` value is
 * refused, so no credential can sit in the settings (REQ-CH-004).
 */
const hostSchema = z
  .string()
  .min(1)
  .max(253)
  .regex(
    /^(?:[A-Za-z0-9_](?:[A-Za-z0-9_-]{0,61}[A-Za-z0-9_])?\.)*[A-Za-z0-9_](?:[A-Za-z0-9_-]{0,61}[A-Za-z0-9_])?$|^\[?[0-9A-Fa-f:.]+\]?$/,
    'Expected a host name or an IP address, not a URL',
  );

const NAME = /^\P{Cc}+$/u;

/** Connection fields both directions share. */
export const databaseConnectionShape = {
  dialect: z
    .enum(DATABASE_DIALECTS)
    .default('postgres')
    .describe(
      'Database server: postgres (PostgreSQL), mysql or mssql (SQL Server). Default postgres.',
    ),
  host: hostSchema.describe(
    'Host name or IP address of the database server, never a URL. A destination inside the deployment is refused.',
  ),
  /** Default: the dialect's port (5432 PostgreSQL, 3306 MySQL, 1433 SQL Server). */
  port: z
    .number()
    .int()
    .min(1)
    .max(65_535)
    .optional()
    .describe(
      "TCP port. Unset means the dialect's port: 5432 PostgreSQL, 3306 MySQL, 1433 SQL Server.",
    ),
  database: z
    .string()
    .min(1)
    .max(128)
    .regex(NAME, 'Control characters are not allowed')
    .describe('Name of the database to connect to.'),
  user: z
    .string()
    .min(1)
    .max(128)
    .regex(NAME, 'Control characters are not allowed')
    .describe('User name Spur signs in with. The password is a secret field.'),
  /** Verified TLS (REQ-SEC-004). Turning it off is refused under runtime `aws`. */
  tls: z
    .boolean()
    .default(true)
    .describe(
      'Connect with verified TLS. Turning it off is refused under runtime aws. Default on.',
    ),
  connectTimeoutMs: z
    .number()
    .int()
    .min(100)
    .max(300_000)
    .default(DATABASE_DEFAULTS.connectTimeoutMs)
    .describe('Milliseconds allowed for connecting and signing in. Default 20000.'),
  /** Limit for one statement on the server (Q-745 point 5). */
  statementTimeoutMs: z
    .number()
    .int()
    .min(1_000)
    .max(900_000)
    .default(DATABASE_DEFAULTS.statementTimeoutMs)
    .describe('Milliseconds one statement may run on the server. Default 30000.'),
};

export interface DatabaseConnectionSettings {
  dialect: DatabaseDialectName;
  host: string;
  port?: number | undefined;
  database: string;
  user: string;
  tls: boolean;
  connectTimeoutMs: number;
  statementTimeoutMs: number;
}

const statement = z.string().min(1).max(20_000);

export const DATABASE_POST_ACTIONS = ['none', 'update'] as const;

const inboundShape = {
  ...databaseConnectionShape,
  /** One SELECT; `:watermark` is the only parameter (Q-745 point 1). */
  query: statement.describe(
    'One SELECT statement, without ;, whose rows become one JSON document. :watermark is the only parameter it may use.',
  ),
  /** Result column whose highest value read is kept and passed as `:watermark` next time. */
  watermarkColumn: databaseIdentifierSchema
    .optional()
    .describe(
      'Result column whose highest value read is kept and passed as :watermark on the next poll. Required unless the post-action is update.',
    ),
  /** `:watermark` before the first stored file; default null. */
  initialWatermark: z
    .string()
    .min(1)
    .max(200)
    .optional()
    .describe('Value of :watermark before the first file is stored. Unset means null.'),
  /** `none` keeps a watermark; `update` runs `update` once per row read, after the store. */
  postAction: z
    .enum(DATABASE_POST_ACTIONS)
    .default('none')
    .describe(
      'none relies on the watermark; update runs the update statement once for each row read, after the file is stored. Default none.',
    ),
  /** One UPDATE whose `:name` parameters are columns of the row read. */
  update: statement
    .optional()
    .describe(
      'One UPDATE statement, without ;, whose :name parameters are columns of the row read. Required with post-action update, refused otherwise.',
    ),
  /** Most rows in one file (Q-745 point 2). */
  maxRows: z
    .number()
    .int()
    .positive()
    .max(100_000)
    .default(DATABASE_DEFAULTS.maxRows)
    .describe('Most rows in one file. Default 10000, at most 100000.'),
  /** Rows are complete when committed, so nothing waits for a second listing. */
  minAgeSeconds: z
    .number()
    .int()
    .nonnegative()
    .max(86_400)
    .default(0)
    .describe(
      'Seconds to wait before a poll reads. Rows are complete when committed, so the default is 0; at most 86400.',
    ),
};

type InboundShape = z.infer<z.ZodObject<typeof inboundShape>>;

/**
 * Words that start a T-SQL statement (Q-950). SQL Server runs a batch of several
 * statements without any `;` between them, so in an `update` for `mssql` none of these may
 * stand outside parentheses after the first word, `set` only once, and `else` and `end` only
 * inside a `case` expression. A column named like
 * one of them is written quoted: "end". A `with` that opens a second statement must be
 * followed by one of them, so it needs no rule of its own.
 */
const MSSQL_STATEMENT_WORDS = new Set(
  (
    'add alter backup begin break bulk checkpoint close commit continue create dbcc deallocate ' +
    'declare delete deny disable drop else enable end exec execute fetch get goto grant if ' +
    'insert kill merge move open print raiserror readtext receive reconfigure restore return ' +
    'revert revoke rollback save select send setuser shutdown throw truncate update ' +
    'updatetext use waitfor while writetext'
  ).split(' '),
);

/** True when an `update` for SQL Server can hold a second statement (Q-950). */
function mssqlSecondStatement(words: readonly string[]): boolean {
  let sets = 0;
  let cases = 0;
  return words.slice(1).some((word) => {
    if (word === 'set') return ++sets > 1;
    if (word === 'case') cases++;
    if (word === 'else' && cases > 0) return false;
    if (word === 'end' && cases > 0) {
      cases--;
      return false;
    }
    return MSSQL_STATEMENT_WORDS.has(word);
  });
}

function checkStatement(
  sql: string | undefined,
  keyword: string,
  path: string,
  ctx: z.RefinementCtx,
  dialect: DatabaseDialectName,
) {
  if (sql === undefined) return undefined;
  const scan = scanSql(sql, dialect);
  if (scan.firstWord !== keyword || scan.semicolon) {
    ctx.addIssue({
      code: 'custom',
      path: [path],
      message: `Expected one ${keyword.toUpperCase()} statement without ;`,
    });
  }
  if (scan.unsupported) {
    ctx.addIssue({
      code: 'custom',
      path: [path],
      message:
        "Unsupported syntax: E'…' strings, $ quoting, MySQL /*! */ or --x comments, or a " +
        'letter glued to a number on SQL Server',
    });
  }
  // The row cap wraps the query in parentheses: an unbalanced `)` could close them early.
  if (!scan.balanced) {
    ctx.addIssue({ code: 'custom', path: [path], message: 'Unbalanced parentheses' });
  }
  if (dialect === 'mssql' && keyword === 'update' && mssqlSecondStatement(scan.topWords)) {
    ctx.addIssue({
      code: 'custom',
      path: [path],
      message: 'Expected one UPDATE statement; quote a column named like a keyword',
    });
  }
  return scan;
}

function refineInbound(s: InboundShape, ctx: z.RefinementCtx): void {
  const query = checkStatement(s.query, 'select', 'query', ctx, s.dialect);
  const names = new Set(query?.names);
  if ([...names].some((name) => name !== 'watermark')) {
    ctx.addIssue({ code: 'custom', path: ['query'], message: 'The only parameter is :watermark' });
  }
  if (s.watermarkColumn !== undefined && !names.has('watermark')) {
    ctx.addIssue({ code: 'custom', path: ['query'], message: 'The query must use :watermark' });
  }
  if (s.watermarkColumn === undefined && names.has('watermark')) {
    ctx.addIssue({ code: 'custom', path: ['watermarkColumn'], message: 'Set watermarkColumn' });
  }
  if (s.postAction === 'none' && s.watermarkColumn === undefined) {
    ctx.addIssue({
      code: 'custom',
      path: ['watermarkColumn'],
      message: 'A watermark column is required unless postAction is update',
    });
  }
  if (s.postAction === 'update' && s.update === undefined) {
    ctx.addIssue({ code: 'custom', path: ['update'], message: 'update is required for update' });
  }
  if (s.postAction !== 'update' && s.update !== undefined) {
    ctx.addIssue({ code: 'custom', path: ['update'], message: 'update needs postAction update' });
  }
  if (s.initialWatermark !== undefined && s.watermarkColumn === undefined) {
    ctx.addIssue({ code: 'custom', path: ['initialWatermark'], message: 'Set watermarkColumn' });
  }
  checkStatement(s.update, 'update', 'update', ctx, s.dialect);
}

/** Inbound `database`: the connection, the query and the watermark or post-action. */
export const databaseInboundSettingsSchema = inboundSettingsSchema(inboundShape).superRefine(
  (s, ctx) => refineInbound(s as InboundShape, ctx),
);
export type DatabaseInboundSettings = z.infer<typeof databaseInboundSettingsSchema>;

/** Outbound `database`: the connection, the table, the column map and the write mode. */
export const databaseOutboundSettingsSchema = z
  .strictObject({
    ...commonOutboundShape,
    ...databaseConnectionShape,
    table: databaseTableSchema.describe(
      'Table rows are written to, optionally with its schema: table or schema.table.',
    ),
    /** JSON field to column; absent, each row's own keys are the columns. */
    columns: z
      .array(
        z.strictObject({
          field: z.string().min(1).max(200).describe('Field of a row in the JSON document.'),
          column: databaseIdentifierSchema.describe('Table column the field is written to.'),
        }),
      )
      .min(1)
      .max(500)
      .optional()
      .describe(
        "Which JSON field goes to which column, 1 to 500 pairs. Unset uses each row's own keys as the columns.",
      ),
    mode: z
      .enum(['insert', 'upsert'])
      .default('insert')
      .describe(
        'insert adds every row; upsert updates the row with the same key columns, or adds it. Default insert.',
      ),
    /** Columns of the unique key an upsert matches on (Q-745 point 4). */
    keyColumns: z
      .array(databaseIdentifierSchema)
      .min(1)
      .max(32)
      .optional()
      .describe(
        'Columns of the unique key an upsert matches on, 1 to 32. Required with upsert, refused otherwise.',
      ),
  })
  .superRefine((s, ctx) => {
    if (s.mode === 'upsert' && s.keyColumns === undefined) {
      ctx.addIssue({ code: 'custom', path: ['keyColumns'], message: 'Upsert needs keyColumns' });
    }
    if (s.mode !== 'upsert' && s.keyColumns !== undefined) {
      ctx.addIssue({ code: 'custom', path: ['keyColumns'], message: 'Only used with upsert' });
    }
    const mapped = s.columns?.map((c) => c.column);
    if (mapped !== undefined && new Set(mapped).size !== mapped.length) {
      ctx.addIssue({ code: 'custom', path: ['columns'], message: 'A column is mapped twice' });
    }
    if (mapped !== undefined && s.keyColumns?.some((k) => !mapped.includes(k))) {
      ctx.addIssue({
        code: 'custom',
        path: ['keyColumns'],
        message: 'Every key column must be a mapped column',
      });
    }
  });
export type DatabaseOutboundSettings = z.infer<typeof databaseOutboundSettingsSchema>;

export const DATABASE_SECRET_FIELDS: readonly SecretField[] = [
  { name: 'password', required: true, description: 'Database password' },
  { name: 'caCert', required: false, description: 'PEM CA certificate to trust (pinned)' },
];
