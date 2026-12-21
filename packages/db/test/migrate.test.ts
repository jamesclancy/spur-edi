import { describe, expect, it } from 'vitest';
import {
  defaultMigrationsDir,
  loadMigrations,
  type Migration,
  migrateUp,
  migrationStatus,
  type Queryable,
  sha256,
} from '../src/migrate.ts';

/** In-memory stand-in for one PostgreSQL session; records every statement. */
function fakeClient(applied: { id: string; checksum: string }[] = [], failOn?: string) {
  const log: string[] = [];
  const rows = applied.map((a) => ({ ...a, applied_at: new Date(0) }));
  const client: Queryable = {
    async query(text: string, params?: unknown[]) {
      log.push(text.trim().split(/\s+/).slice(0, 3).join(' '));
      if (failOn !== undefined && text === failOn) throw new Error('boom');
      if (text.startsWith('SELECT id, checksum')) return { rows } as never;
      if (text.includes('to_regclass')) return { rows: [{ present: applied.length > 0 }] } as never;
      if (text.startsWith('INSERT INTO spur_meta.migration')) {
        rows.push({
          id: String(params?.[0]),
          checksum: String(params?.[1]),
          applied_at: new Date(1),
        });
      }
      return { rows: [] } as never;
    },
  };
  return { client, log };
}

const m = (id: string, sql = `CREATE TABLE ${id} ();`): Migration => ({
  id,
  sql,
  checksum: sha256(sql),
});

describe('migration runner (WP-005)', () => {
  it('REQ-DB-007 loads migrations in journal order with checksums', () => {
    const dir = new URL('./fixtures/migrations-ok/', import.meta.url).pathname;
    const list = loadMigrations(dir);
    expect(list.map((x) => x.id)).toEqual(['0000_first', '0001_second']);
    expect(list[0]?.checksum).toBe(sha256('CREATE TABLE a (id int);\n'));
    expect(loadMigrations(dir.slice(0, -1)).map((x) => x.id)).toEqual([
      '0000_first',
      '0001_second',
    ]);
  });

  it('REQ-DB-007 the package migrations are drizzle-kit output plus the hand-written RLS file', () => {
    expect(defaultMigrationsDir()).toMatch(/packages\/db\/migrations\/$/);
    const ids = loadMigrations().map((x) => x.id);
    expect(ids[0]).toBe('0000_config_tables');
    expect(ids).toContain('0001_rls_roles_grants');
  });

  it('REQ-DB-007 up applies each pending migration in its own transaction under a lock', async () => {
    const { client, log } = fakeClient();
    expect(await migrateUp(client, [m('a'), m('b')])).toEqual(['a', 'b']);
    expect(log[0]).toBe('SELECT pg_advisory_lock($1)');
    expect(log.at(-1)).toBe('SELECT pg_advisory_unlock($1)');
    expect(log.filter((l) => l === 'BEGIN')).toHaveLength(2);
    expect(log.filter((l) => l === 'COMMIT')).toHaveLength(2);
  });

  it('REQ-DB-007 re-running up applies nothing', async () => {
    const all = [m('a'), m('b')];
    const { client, log } = fakeClient(all);
    expect(await migrateUp(client, all)).toEqual([]);
    expect(log).not.toContain('BEGIN');
  });

  it('REQ-DB-007 a changed applied migration is refused', async () => {
    const { client, log } = fakeClient([{ id: 'a', checksum: 'old' }]);
    await expect(migrateUp(client, [m('a')])).rejects.toMatchObject({ code: 'INTERNAL' });
    expect(log.at(-1)).toBe('SELECT pg_advisory_unlock($1)');
  });

  it('REQ-DB-007 a failing migration is rolled back and reported', async () => {
    const bad = m('bad', 'SELECT broken;');
    const { client, log } = fakeClient([], bad.sql);
    await expect(migrateUp(client, [bad])).rejects.toMatchObject({
      code: 'INTERNAL',
      details: { migration: 'bad' },
    });
    expect(log).toContain('ROLLBACK');
    expect(log).not.toContain('COMMIT');
  });

  it('REQ-DB-007 status lists every migration as applied or pending', async () => {
    const empty = fakeClient();
    expect(await migrationStatus(empty.client, [m('a')])).toEqual([
      { id: 'a', applied: false, appliedAt: null },
    ]);
    const some = fakeClient([{ id: 'a', checksum: 'x' }]);
    expect(await migrationStatus(some.client, [m('a'), m('b')])).toEqual([
      { id: 'a', applied: true, appliedAt: new Date(0) },
      { id: 'b', applied: false, appliedAt: null },
    ]);
  });
});
