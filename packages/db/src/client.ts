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
