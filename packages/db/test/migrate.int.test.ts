import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';
import { loadMigrations, migrateUp, migrationStatus } from '../src/migrate.ts';
import { dumpSchema, freshDatabase, withClient } from './helpers.ts';

const execFileAsync = promisify(execFile);

describe('WP-005 AC2 forward-only migrations', () => {
  it('WP-005 AC2 REQ-DB-007 up on an empty database, then a second up applies nothing', async () => {
    const db = await freshDatabase();
    const all = loadMigrations().map((m) => m.id);
    await withClient(db.owner, async (client) => {
      expect(await migrationStatus(client)).toEqual(
        all.map((id) => ({ id, applied: false, appliedAt: null })),
      );

      expect(await migrateUp(client)).toEqual(all);
      const first = await dumpSchema(client);

      expect(await migrateUp(client)).toEqual([]);
      expect(await dumpSchema(client)).toBe(first);

      const status = await migrationStatus(client);
      expect(status.map((s) => s.id)).toEqual(all);
      expect(status.every((s) => s.applied && s.appliedAt instanceof Date)).toBe(true);
    });
  });

  it('WP-005 AC2 REQ-DB-007 migrations run as spur_owner, which owns every table', async () => {
    const db = await freshDatabase();
    await withClient(db.owner, async (client) => {
      await migrateUp(client);
      const { rows } = await client.query<{ owner: string }>(
        `SELECT DISTINCT tableowner AS owner FROM pg_tables WHERE schemaname = 'public'`,
      );
      expect(rows).toEqual([{ owner: 'spur_owner' }]);
    });
  });

  it('WP-005 AC2 REQ-DB-007 a changed applied migration is refused (fix forward)', async () => {
    const db = await freshDatabase();
    await withClient(db.owner, async (client) => {
      const migrations = loadMigrations();
      await migrateUp(client, migrations);
      const tampered = migrations.map((m, i) => (i === 0 ? { ...m, checksum: 'changed' } : m));
      await expect(migrateUp(client, tampered)).rejects.toMatchObject({ code: 'INTERNAL' });
    });
  });

  it('WP-005 AC2 REQ-DB-007 a failing migration rolls back and is not recorded', async () => {
    const db = await freshDatabase();
    await withClient(db.owner, async (client) => {
      const broken = [
        { id: '9999_broken', sql: 'CREATE TABLE ok (id int); SELECT 1/0;', checksum: 'x' },
      ];
      await expect(migrateUp(client, broken)).rejects.toMatchObject({ code: 'INTERNAL' });
      const { rows } = await client.query("SELECT to_regclass('public.ok') AS t");
      expect(rows[0]).toEqual({ t: null });
      expect(await migrationStatus(client, broken)).toEqual([
        { id: '9999_broken', applied: false, appliedAt: null },
      ]);
    });
  });
});

describe('WP-005 AC2 migrate and seed commands', () => {
  const run = (script: string, args: string[], url: string) =>
    execFileAsync(process.execPath, [fileURLToPath(new URL(script, import.meta.url)), ...args], {
      env: { ...process.env, SPUR_DB_OWNER_URL: url },
    });

  it('WP-005 AC2 REQ-DB-007 `migrate up` applies, a second run is up to date, `status` lists all applied', async () => {
    const db = await freshDatabase();
    const { host, port, database, user, password } = db.owner;
    const url = `postgres://${user}:${password as string}@${host}:${port}/${database}`;
    const ids = loadMigrations().map((m) => m.id);

    expect((await run('../src/cli/migrate.ts', ['up'], url)).stdout).toContain(ids.at(-1));
    expect((await run('../src/cli/migrate.ts', ['up'], url)).stdout).toBe('Up to date.\n');
    expect((await run('../src/cli/migrate.ts', ['status'], url)).stdout).toBe(
      ids.map((id) => `applied  ${id}\n`).join(''),
    );
    expect((await run('../src/cli/seed.ts', [], url)).stdout).toContain('Seeded');
    expect((await run('../src/cli/seed.ts', [], url)).stdout).toContain('Seeded');
  });
});
