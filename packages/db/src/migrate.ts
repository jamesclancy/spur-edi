import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { SpurError } from '@spur/domain';
import { z } from 'zod';

/**
 * Forward-only migration runner (REQ-DB-007, Q-005). Applies the SQL files listed in
 * `migrations/meta/_journal.json` (drizzle-kit output plus hand-written SQL) in order, each in
 * its own transaction, and records them in `spur_meta.migration`. Run it as spur_owner.
 * Re-running applies nothing. An applied file whose content changed is an error: fix forward.
 */

/** One connection; transactions need every statement on the same session. */
export interface Queryable {
  query<R extends Record<string, unknown> = Record<string, unknown>>(
    text: string,
    params?: unknown[],
  ): Promise<{ rows: R[] }>;
}

export interface Migration {
  id: string;
  sql: string;
  checksum: string;
}

export interface MigrationStatus {
  id: string;
  applied: boolean;
  appliedAt: Date | null;
}

const journalSchema = z.object({
  entries: z.array(z.object({ idx: z.int().nonnegative(), tag: z.string().regex(/^[\w-]+$/) })),
});

/** Advisory lock key so two runners never apply migrations at the same time. */
const LOCK_KEY = 7_305_001;

const ENSURE_META = [
  'CREATE SCHEMA IF NOT EXISTS spur_meta',
  `CREATE TABLE IF NOT EXISTS spur_meta.migration (
     id text PRIMARY KEY,
     checksum text NOT NULL,
     applied_at timestamptz NOT NULL DEFAULT now()
   )`,
];

/** The migrations directory of this package, from src/ or from dist/src/. */
export function defaultMigrationsDir(): string {
  for (const relative of ['../migrations/', '../../migrations/']) {
    const dir = fileURLToPath(new URL(relative, import.meta.url));
    if (existsSync(`${dir}meta/_journal.json`)) return dir;
  }
  throw new SpurError('INTERNAL', 'Migrations directory not found');
}

export const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex');

/** Reads the migrations in journal order. */
export function loadMigrations(dir: string = defaultMigrationsDir()): Migration[] {
  const base = dir.endsWith('/') ? dir : `${dir}/`;
  const journal = journalSchema.parse(
    JSON.parse(readFileSync(`${base}meta/_journal.json`, 'utf8')),
  );
  return [...journal.entries]
    .sort((a, b) => a.idx - b.idx)
    .map(({ tag }) => {
      const sql = readFileSync(`${base}${tag}.sql`, 'utf8');
      return { id: tag, sql, checksum: sha256(sql) };
    });
}

async function appliedMigrations(
  client: Queryable,
): Promise<Map<string, { checksum: string; appliedAt: Date }>> {
  const { rows } = await client.query<{ id: string; checksum: string; applied_at: Date }>(
    'SELECT id, checksum, applied_at FROM spur_meta.migration',
  );
  return new Map(rows.map((r) => [r.id, { checksum: r.checksum, appliedAt: r.applied_at }]));
}

/** Applies every pending migration; returns the ids applied, empty when up to date. */
export async function migrateUp(
  client: Queryable,
  migrations: Migration[] = loadMigrations(),
): Promise<string[]> {
  await client.query('SELECT pg_advisory_lock($1)', [LOCK_KEY]);
  try {
    for (const statement of ENSURE_META) await client.query(statement);
    const applied = await appliedMigrations(client);
    const done: string[] = [];
    for (const migration of migrations) {
      const existing = applied.get(migration.id);
      if (existing) {
        if (existing.checksum !== migration.checksum) {
          throw new SpurError('INTERNAL', 'An applied migration was changed; fix forward instead', {
            details: { migration: migration.id },
          });
        }
        continue;
      }
      await client.query('BEGIN');
      try {
        await client.query(migration.sql);
        await client.query('INSERT INTO spur_meta.migration (id, checksum) VALUES ($1, $2)', [
          migration.id,
          migration.checksum,
        ]);
        await client.query('COMMIT');
      } catch (error) {
        await client.query('ROLLBACK');
        throw new SpurError('INTERNAL', 'Migration failed', {
          details: { migration: migration.id },
          cause: error,
        });
      }
      done.push(migration.id);
    }
    return done;
  } finally {
    await client.query('SELECT pg_advisory_unlock($1)', [LOCK_KEY]);
  }
}

/** Every known migration with whether it is applied. */
export async function migrationStatus(
  client: Queryable,
  migrations: Migration[] = loadMigrations(),
): Promise<MigrationStatus[]> {
  const { rows } = await client.query<{ present: boolean }>(
    "SELECT to_regclass('spur_meta.migration') IS NOT NULL AS present",
  );
  const applied = rows[0]?.present ? await appliedMigrations(client) : new Map();
  return migrations.map(({ id }) => {
    const row = applied.get(id);
    return { id, applied: row !== undefined, appliedAt: row?.appliedAt ?? null };
  });
}
