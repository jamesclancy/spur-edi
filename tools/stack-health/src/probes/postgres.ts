import pg from 'pg';
import { z } from 'zod';
import type { StackConfig } from '../config.ts';
import type { Probe } from '../runner.ts';

export type Query = (sql: string, params?: unknown[]) => Promise<Record<string, unknown>[]>;

const roleSchema = z.object({
  rolbypassrls: z.boolean(),
  rolsuper: z.boolean(),
});
const ownerSchema = z.object({ owner: z.string() });

/**
 * `select 1` as the application role, then REQ-DB-001: `spur_app` cannot bypass RLS, is
 * not a superuser, and does not own the `spur` database, which `spur_owner` owns (AC5).
 */
export async function checkDatabase(
  query: Query,
  appRole: string,
  database: string,
): Promise<void> {
  const one = await query('select 1 as one');
  if (one[0]?.one !== 1) throw new Error('select 1 did not return 1');

  const roles = await query(
    'select rolbypassrls, rolsuper from pg_catalog.pg_roles where rolname = $1',
    [appRole],
  );
  if (roles.length !== 1) throw new Error(`role ${appRole} does not exist`);
  const role = roleSchema.parse(roles[0]);
  if (role.rolbypassrls) throw new Error(`role ${appRole} can bypass RLS`);
  if (role.rolsuper) throw new Error(`role ${appRole} is a superuser`);

  const owners = await query(
    'select pg_catalog.pg_get_userbyid(datdba) as owner from pg_catalog.pg_database where datname = $1',
    [database],
  );
  if (owners.length !== 1) throw new Error(`database ${database} does not exist`);
  const { owner } = ownerSchema.parse(owners[0]);
  if (owner === appRole) throw new Error(`role ${appRole} owns database ${database}`);
  if (owner !== 'spur_owner')
    throw new Error(`database ${database} is owned by ${owner}, not spur_owner`);
}

export function postgresProbe(config: StackConfig): Probe {
  return {
    name: 'postgres',
    async check(signal) {
      const client = new pg.Client({
        host: config.host,
        port: config.ports.postgres,
        user: config.postgres.user,
        password: config.postgres.password,
        database: config.postgres.database,
        connectionTimeoutMillis: 5_000,
        query_timeout: 5_000,
      });
      const onAbort = (): void => void client.end().catch(() => undefined);
      signal.addEventListener('abort', onAbort, { once: true });
      try {
        await client.connect();
        await checkDatabase(
          async (sql, params) => (await client.query(sql, params)).rows,
          config.postgres.user,
          config.postgres.database,
        );
      } finally {
        signal.removeEventListener('abort', onAbort);
        await client.end().catch(() => undefined);
      }
    },
  };
}
