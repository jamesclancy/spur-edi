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

/** Adapter set of the process (REQ-ARC-002). */
export type DbRuntime = 'aws' | 'local' | 'memory';

/** URL settings that turn TLS off, make it optional or skip the certificate check (R-08). */
const WEAK_TLS: Record<string, readonly string[]> = {
  sslmode: ['disable', 'allow', 'prefer', 'no-verify'],
  ssl: ['false', '0', 'no-verify'],
  // SPEC-Q-475: libpq semantics make `sslmode=require` skip the certificate check.
  uselibpqcompat: ['true'],
};

/**
 * The connection config for a database URL under a runtime. Under `aws` the server certificate is
 * always verified (`ssl: true`, REQ-SEC-004), and a URL whose settings turn TLS off or make it
 * optional is CONFIG_INVALID; the error names `variable`, never the URL, which holds a password.
 * Under `local` and `memory` the URL is used as it is (the local container has no TLS).
 */
export function connectionConfigFor(
  runtime: DbRuntime,
  url: string,
  variable = 'SPUR_DATABASE_URL',
): { connectionString: string; ssl?: true } {
  if (runtime !== 'aws') return { connectionString: url };
  const query = url.includes('?') ? url.slice(url.indexOf('?') + 1).split('#')[0] : '';
  for (const [name, value] of new URLSearchParams(query)) {
    const weak = WEAK_TLS[name.toLowerCase()];
    if (weak?.includes(value.trim().toLowerCase())) {
      throw new SpurError(
        'CONFIG_INVALID',
        `${variable} must not turn database TLS off or make it optional under SPUR_RUNTIME=aws (${name.toLowerCase()})`,
        { details: { variable, setting: name.toLowerCase() } },
      );
    }
  }
  return { connectionString: url, ssl: true };
}
