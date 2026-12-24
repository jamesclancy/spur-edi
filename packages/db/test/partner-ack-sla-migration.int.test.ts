import { describe, expect, it } from 'vitest';
import { loadMigrations, migrateUp } from '../src/migrate.ts';
import { fid, freshDatabase, inTenant, sqlState, tenantId, withClient } from './helpers.ts';

const MIGRATION = '0004_partner_ack_sla_nullable';

describe('CR-032 partner.ack_sla_minutes may be empty', () => {
  it('REQ-DB-004 REQ-DB-007 WP-317 AC3 the migration keeps positive deadlines, empties 0 and less, and forces RLS again', async () => {
    const db = await freshDatabase();
    const all = loadMigrations();
    const at = all.findIndex((m) => m.id === MIGRATION);
    expect(at).toBeGreaterThan(0);
    await withClient(db.owner, async (owner) => {
      await migrateUp(owner, all.slice(0, at));
      const minutes = [1440, 60, 0, -5];
      for (const k of [1, 2] as const) {
        const t = tenantId(k);
        await owner.query('BEGIN');
        await owner.query("SELECT set_config('app.tenant_id', $1, true)", [t]);
        await owner.query(
          `INSERT INTO tenant (id, slug, name, settings, created_at) VALUES ($1, $2, $2, '{}', now())`,
          [t, `t${k}`],
        );
        for (const [i, m] of minutes.entries()) {
          await owner.query(
            `INSERT INTO partner (id, tenant_id, code, name, is_self, active, ack_sla_minutes, attributes)
             VALUES ($1, $2, $3, $3, false, true, $4, '{}')`,
            [fid(k, i + 1), t, `P${i}`, m],
          );
        }
        await owner.query('COMMIT');
      }

      // Run as the owner, whom forced RLS limits like any other role.
      expect(await migrateUp(owner, all)).toEqual(all.slice(at).map((m) => m.id));

      for (const k of [1, 2] as const) {
        const rows = await inTenant(owner, tenantId(k), async () => {
          const result = await owner.query<{ code: string; ack_sla_minutes: number | null }>(
            'SELECT code, ack_sla_minutes FROM partner ORDER BY code',
          );
          return result.rows.map((r) => r.ack_sla_minutes);
        });
        expect(rows).toEqual([1440, 60, null, null]);
      }

      const { rows: flags } = await owner.query<{ force: boolean; enabled: boolean }>(
        `SELECT relforcerowsecurity AS force, relrowsecurity AS enabled FROM pg_class
          WHERE relname = 'partner' AND relnamespace = 'public'::regnamespace`,
      );
      expect(flags).toEqual([{ force: true, enabled: true }]);

      const insert = (id: string, value: number | null) =>
        inTenant(owner, tenantId(1), () =>
          owner.query(
            `INSERT INTO partner (id, tenant_id, code, name, is_self, active, ack_sla_minutes, attributes)
             VALUES ($1, $2, $3, 'N', false, true, $4, '{}')`,
            [id, tenantId(1), `N${id.slice(-2)}`, value],
          ),
        );
      expect(await sqlState(insert(fid(1, 90), 0))).toBe('23514');
      expect(await sqlState(insert(fid(1, 91), -1))).toBe('23514');
      expect(await sqlState(insert(fid(1, 92), null))).toBe('none');
    });
  });
});
