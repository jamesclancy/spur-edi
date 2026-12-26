import { SpurError } from '@spur/domain';
import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import pg from 'pg';
import { z } from 'zod';
import * as schema from '../schema/index.ts';

export type Schema = typeof schema;
/** A Drizzle client over the configuration database. */
export type Database = NodePgDatabase<Schema>;

const poolOptions = {
  /** Maximum pool size. */
  max: z.int().min(1).max(100).optional(),
  /** Require TLS (Aurora); the local container has none. */
  ssl: z.boolean().optional(),
  /** Name reported in pg_stat_activity. */
  applicationName: z.string().min(1).max(63).optional(),
};

/** Connection config, validated at the boundary (REQ-CON-003). */
export const dbConnectionConfigSchema = z.union([
  z.strictObject({
    connectionString: z.string().regex(/^postgres(ql)?:\/\//, 'A postgres:// URL'),
    ...poolOptions,
  }),
  z.strictObject({
    host: z.string().min(1),
    port: z.int().min(1).max(65_535),
    database: z.string().min(1),
    user: z.string().min(1),
    password: z.string().min(1),
    ...poolOptions,
  }),
]);
export type DbConnectionConfig = z.infer<typeof dbConnectionConfigSchema>;

export interface DbClient {
  db: Database;
  pool: pg.Pool;
  close(): Promise<void>;
}

/**
 * Parses a connection config. Throws CONFIG_INVALID naming the bad fields only: the
 * details never carry the input, which holds a password.
 */
export function parseDbConnectionConfig(input: unknown): DbConnectionConfig {
  const result = dbConnectionConfigSchema.safeParse(input);
  if (!result.success) {
    throw new SpurError('CONFIG_INVALID', 'Invalid database connection config', {
      details: {
        fields: [...new Set(result.error.issues.flatMap((i) => i.path.map(String)))].sort(),
      },
    });
  }
  return result.data;
}

/** Pool options for node-postgres from a validated config. */
export function toPoolConfig(config: DbConnectionConfig): pg.PoolConfig {
  const { ssl, max, applicationName, ...connection } = config;
  return {
    ...connection,
    ...(max === undefined ? {} : { max }),
    ...(applicationName === undefined ? {} : { application_name: applicationName }),
    ...(ssl === true ? { ssl: { rejectUnauthorized: true } } : {}),
  };
}

/** Creates a pooled Drizzle client from a Zod-validated connection config. */
export function createDbClient(input: unknown): DbClient {
  const pool = new pg.Pool(toPoolConfig(parseDbConnectionConfig(input)));
  const db = drizzle(pool, { schema });
  return { db, pool, close: () => pool.end() };
}

/**
 * A Drizzle client on one session (WP-606b): every statement, transactions included, runs on
 * that connection. The caller owns the session and releases it.
 */
export function databaseOn(session: pg.PoolClient | pg.Client): Database {
  return drizzle(session, { schema });
}

/** Adapter set of the process (REQ-ARC-002). */
export type DbRuntime = 'aws' | 'local' | 'memory';

/**
 * The only values a URL may give its TLS settings under `aws` (R-08). Any other value, an empty
 * one included, is refused: node-postgres lets URL settings override the `ssl` option, and reads
 * `ssl=` as TLS off. SPEC-Q-475: `uselibpqcompat` is refused with any value, because libpq
 * semantics make `sslmode=require` skip the certificate check.
 */
const SAFE_TLS: Record<string, readonly string[]> = {
  ssl: ['true', '1'],
  sslmode: ['require', 'verify-ca', 'verify-full'],
  uselibpqcompat: [],
};

function weakTls(variable: string, setting: string): SpurError {
  return new SpurError(
    'CONFIG_INVALID',
    `${variable} must not turn database TLS off or make it optional under SPUR_RUNTIME=aws (${setting})`,
    { details: { variable, setting } },
  );
}

/**
 * The connection config for a database URL under a runtime. Under `aws` the server certificate is
 * always verified (`ssl: true`, REQ-SEC-004): a URL TLS setting outside the allow-list, or a URL
 * that node-postgres would not turn into verified TLS, is CONFIG_INVALID. The error names
 * `variable` and the setting, never the URL, which holds a password. Under `local` and `memory`
 * the URL is used as it is (the local container has no TLS).
 */
export function connectionConfigFor(
  runtime: DbRuntime,
  url: string,
  variable = 'SPUR_DATABASE_URL',
): { connectionString: string; ssl?: true } {
  if (runtime !== 'aws') return { connectionString: url };
  const query = url.includes('?') ? url.slice(url.indexOf('?') + 1).split('#')[0] : '';
  for (const [rawName, value] of new URLSearchParams(query)) {
    const name = rawName.toLowerCase();
    const safe = SAFE_TLS[name];
    if (safe !== undefined && !safe.includes(value)) throw weakTls(variable, name);
  }
  const config = { connectionString: url, ssl: true as const };
  // Belt and braces: what node-postgres itself makes of the URL merged over `ssl: true`.
  // Building a client parses the config without connecting.
  let ssl: unknown;
  try {
    ssl = new pg.Client(toPoolConfig(config)).ssl;
  } catch {
    // Settings node-postgres refuses (for example a CA file it cannot read); its message may
    // quote the URL, so it is not passed on.
    throw weakTls(variable, 'tls');
  }
  // `true` and an object without `rejectUnauthorized: false` both verify the certificate.
  const verified =
    ssl === true ||
    (typeof ssl === 'object' && ssl !== null && Reflect.get(ssl, 'rejectUnauthorized') !== false);
  if (!verified) throw weakTls(variable, 'tls');
  return config;
}
