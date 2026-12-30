import { randomUUID } from 'node:crypto';
import { afterAll, describe, expect, it } from 'vitest';
import {
  connect,
  fid,
  insertFixtureGraph,
  inTenant,
  migratedDatabase,
  SHARED_GRAMMAR_ID,
  SHARED_USER_ID,
  sqlState,
  tenantId,
  tenantTables,
} from './helpers.ts';

// One migrated database with one row per tenant table for tenants A and B. Every test that
// writes runs in a transaction that is rolled back (inTenant), so the data stays as inserted.
const db = await migratedDatabase();
const owner = await connect(db.owner);
const app = await connect(db.app);
await insertFixtureGraph(owner);

const A = tenantId(1);
const B = tenantId(2);
/** Read from the catalogue, so a new table with tenant_id joins every check below. */
const TABLES = await tenantTables(owner);

afterAll(async () => {
  await app.end();
  await owner.end();
});

/** One row of `table` belonging to `tenant`, as JSON, read by the owner under that tenant. */
async function rowOf(table: string, tenant: string): Promise<Record<string, unknown>> {
  return inTenant(owner, tenant, async () => {
    const { rows } = await owner.query<{ r: Record<string, unknown> }>(
      `SELECT row_to_json(t) AS r FROM ${table} t WHERE tenant_id = $1 LIMIT 1`,
      [tenant],
    );
    if (!rows[0]) throw new Error(`fixture has no ${table} row for ${tenant}`);
    return rows[0].r;
  });
}

const insertJson = (table: string, row: Record<string, unknown>) =>
  app.query(`INSERT INTO ${table} SELECT * FROM json_populate_record(NULL::${table}, $1)`, [
    JSON.stringify(row),
  ]);

const RLS_VIOLATION = '42501';

describe('WP-005 catalogue', () => {
  it('WP-005 AC3 REQ-DB-001 every tenant-owned table of section 7 carries tenant_id (Q-004)', () => {
    expect(TABLES).toEqual([
      'api_key',
      'audit_event',
      'channel',
      'code_list',
      'code_list_entry',
      'config_bundle',
      'config_snapshot',
      'envelope_profile',
      'grammar',
      // CR-089 (WP-804).
      'invitation',
      'mapping',
      'mapping_test_case',
      'mapping_version',
      'membership',
      'partner',
      'partner_group',
      'partner_group_member',
      'partner_identifier',
      'route',
      'route_inbound',
      'route_outbound',
      // CR-091 (WP-809).
      'tenant_email_domain',
      'tenant_identity_provider',
      'translation_rule',
    ]);
  });
});

describe.each(TABLES)('WP-005 AC3 tenant isolation: %s', (table) => {
  it(`REQ-DB-001 REQ-SEC-001 tenant A cannot read tenant B: ${table}`, async () => {
    await inTenant(app, A, async () => {
      const { rows } = await app.query<{ own: number; other: number }>(
        `SELECT count(*) FILTER (WHERE tenant_id = $1)::int AS own,
                count(*) FILTER (WHERE tenant_id IS DISTINCT FROM $1 AND tenant_id IS NOT NULL)::int AS other
           FROM ${table}`,
        [A],
      );
      expect(rows[0]).toEqual({ own: 1, other: 0 });
    });
  });

  it(`REQ-DB-001 REQ-SEC-001 tenant A cannot update tenant B: ${table}`, async () => {
    await inTenant(app, A, async () => {
      const update = app.query(`UPDATE ${table} SET tenant_id = tenant_id WHERE tenant_id = $1`, [
        B,
      ]);
      if (table === 'audit_event') expect(await sqlState(update)).toBe('42501');
      else expect((await update).rowCount).toBe(0);
    });
    await inTenant(app, A, async () => {
      // Moving an own row into tenant B fails the policy's WITH CHECK.
      const move = app.query(`UPDATE ${table} SET tenant_id = $1 WHERE tenant_id = $2`, [B, A]);
      expect(await sqlState(move)).toBe(RLS_VIOLATION);
    });
  });

  it(`REQ-DB-001 REQ-SEC-001 tenant A cannot delete tenant B: ${table}`, async () => {
    await inTenant(app, A, async () => {
      const del = app.query(`DELETE FROM ${table} WHERE tenant_id = $1`, [B]);
      if (table === 'audit_event') expect(await sqlState(del)).toBe('42501');
      else expect((await del).rowCount).toBe(0);
    });
    expect(await rowOf(table, B)).toMatchObject({ tenant_id: B });
  });

  it(`REQ-DB-001 REQ-SEC-001 tenant A cannot insert a row of tenant B: ${table}`, async () => {
    const row = await rowOf(table, B);
    await inTenant(app, A, async () => {
      await expect(insertJson(table, row)).rejects.toThrow(/row-level security/);
    });
  });

  it(`WP-005 AC4 REQ-DB-001 no app.tenant_id: zero rows and no insert: ${table}`, async () => {
    const row = await rowOf(table, A);
    await inTenant(app, null, async () => {
      const { rows } = await app.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM ${table} WHERE tenant_id IS NOT NULL`,
      );
      expect(rows[0]?.n).toBe(0);
      expect(await sqlState(insertJson(table, row))).toBe(RLS_VIOLATION);
    });
  });
});

describe('WP-005 AC3 tenant table', () => {
  it('REQ-DB-001 tenant A sees only its own tenant row and cannot create another', async () => {
    await inTenant(app, A, async () => {
      const { rows } = await app.query<{ id: string }>('SELECT id FROM tenant');
      expect(rows).toEqual([{ id: A }]);
      expect((await app.query('UPDATE tenant SET name = name WHERE id = $1', [B])).rowCount).toBe(
        0,
      );
      const insert = app.query(
        `INSERT INTO tenant (id, slug, name, settings, created_at) VALUES ($1, 'x', 'x', '{}', now())`,
        [randomUUID()],
      );
      expect(await sqlState(insert)).toBe(RLS_VIOLATION);
    });
  });
});

describe('WP-005 AC4 unset tenant', () => {
  it('REQ-DB-001 an empty app.tenant_id behaves like an unset one', async () => {
    await inTenant(app, null, async () => {
      await app.query("SELECT set_config('app.tenant_id', '', true)");
      const { rows } = await app.query<{ n: number }>('SELECT count(*)::int AS n FROM partner');
      expect(rows[0]?.n).toBe(0);
      const tenants = await app.query<{ n: number }>('SELECT count(*)::int AS n FROM tenant');
      expect(tenants.rows[0]?.n).toBe(0);
    });
  });
});

describe('WP-005 AC5 the application role cannot bypass RLS', () => {
  it('REQ-DB-001 spur_app has rolbypassrls = false and is not a superuser', async () => {
    const { rows } = await owner.query(
      "SELECT rolbypassrls, rolsuper FROM pg_roles WHERE rolname = 'spur_app'",
    );
    expect(rows).toEqual([{ rolbypassrls: false, rolsuper: false }]);
  });

  it('REQ-DB-001 RLS is enabled and FORCEd on every tenant table and tenant', async () => {
    const { rows } = await owner.query<{ relname: string }>(
      `SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public' AND c.relkind = 'r'
          AND c.relrowsecurity AND c.relforcerowsecurity ORDER BY 1`,
    );
    expect(rows.map((r) => r.relname)).toEqual([...TABLES, 'tenant'].sort());
  });

  it('REQ-DB-001 spur_app cannot disable or unforce RLS', async () => {
    for (const table of [...TABLES, 'tenant', 'app_user']) {
      expect(await sqlState(app.query(`ALTER TABLE ${table} DISABLE ROW LEVEL SECURITY`))).toBe(
        '42501',
      );
      expect(await sqlState(app.query(`ALTER TABLE ${table} NO FORCE ROW LEVEL SECURITY`))).toBe(
        '42501',
      );
    }
  });

  it('REQ-DB-001 spur_app cannot SET ROLE spur_owner', async () => {
    expect(await sqlState(app.query('SET ROLE spur_owner'))).toBe('42501');
  });

  it('REQ-DB-001 spur_app has data privileges only (no TRUNCATE, REFERENCES or TRIGGER)', async () => {
    const { rows } = await owner.query<{ t: string; p: string }>(
      `SELECT c.relname AS t, p.p FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
         CROSS JOIN unnest(ARRAY['TRUNCATE', 'REFERENCES', 'TRIGGER']) AS p(p)
        WHERE n.nspname = 'public' AND c.relkind = 'r'
          AND has_table_privilege('spur_app', c.oid, p.p)`,
    );
    expect(rows).toEqual([]);
    const meta = await owner.query<{ ok: boolean }>(
      "SELECT has_schema_privilege('spur_app', 'spur_meta', 'USAGE') AS ok",
    );
    expect(meta.rows[0]?.ok).toBe(false);
  });
});

describe('WP-005 AC6 composite foreign keys keep children in their tenant', () => {
  it('REQ-SEC-001 route_outbound cannot reference a route of another tenant', async () => {
    await inTenant(app, A, async () => {
      const insert = app.query(
        `INSERT INTO route_outbound (id, tenant_id, route_id, channel_id, merge_policy, seq)
         VALUES ($1, $2, $3, $4, '{}', 2)`,
        [randomUUID(), A, fid(2, 13), fid(1, 12)],
      );
      expect(await sqlState(insert)).toBe('23503');
    });
  });

  it('REQ-SEC-001 every composite foreign key rejects a parent of another tenant', async () => {
    const { rows: fks } = await owner.query<{ table: string; column: string; parent: string }>(
      `SELECT c.relname AS table, a.attname AS column, p.relname AS parent
         FROM pg_constraint k
         JOIN pg_class c ON c.oid = k.conrelid
         JOIN pg_class p ON p.oid = k.confrelid
         JOIN pg_namespace n ON n.oid = c.relnamespace
         JOIN pg_attribute a ON a.attrelid = k.conrelid AND a.attnum = k.conkey[2]
        WHERE n.nspname = 'public' AND k.contype = 'f' AND cardinality(k.conkey) = 2
        ORDER BY 1, 2`,
    );
    expect(fks.length).toBeGreaterThanOrEqual(23);
    const { rows: textCols } = await owner.query<{ t: string; c: string }>(
      // Text columns of unique keys, changed so the copy trips the foreign key, not a key.
      `SELECT c.relname AS t, a.attname AS c
         FROM pg_constraint k JOIN pg_class c ON c.oid = k.conrelid
         JOIN pg_namespace n ON n.oid = c.relnamespace
         JOIN pg_attribute a ON a.attrelid = k.conrelid AND a.attnum = ANY (k.conkey)
        WHERE n.nspname = 'public' AND k.contype = 'u' AND a.atttypid = 'text'::regtype`,
    );
    for (const fk of fks) {
      const parentOfB = await rowOf(fk.parent, B);
      const row = await rowOf(fk.table, A);
      // A distinct copy of A's row whose foreign key points at tenant B's parent.
      const copy: Record<string, unknown> = { ...row, [fk.column]: parentOfB.id };
      if ('id' in copy) copy.id = randomUUID();
      for (const { t, c } of textCols) {
        if (t === fk.table && typeof copy[c] === 'string') copy[c] = `${copy[c]}-copy`;
      }
      await inTenant(app, A, async () => {
        expect(`${fk.table}.${fk.column}: ${await sqlState(insertJson(fk.table, copy))}`).toBe(
          `${fk.table}.${fk.column}: 23503`,
        );
      });
    }
  });

  it('REQ-SEC-001 a grammar cannot extend a grammar of another tenant', async () => {
    await inTenant(app, A, async () => {
      const insert = app.query(
        `INSERT INTO grammar (id, tenant_id, editype, message_type, version, status, extends_id, body, checksum)
         VALUES ($1, $2, 'edifact', 'INVOIC', 1, 'draft', $3, '{}', 'c')`,
        [randomUUID(), A, fid(2, 6)],
      );
      expect(await sqlState(insert)).toBe('23503');
    });
  });
});

describe('WP-005 AC7 shared grammars', () => {
  it('REQ-DB-001 shared grammars are readable by tenants A and B', async () => {
    for (const tenant of [A, B]) {
      await inTenant(app, tenant, async () => {
        const { rows } = await app.query('SELECT id FROM grammar WHERE tenant_id IS NULL');
        expect(rows).toEqual([{ id: SHARED_GRAMMAR_ID }]);
      });
    }
  });

  it('REQ-DB-001 spur_app cannot insert, update or delete a shared grammar', async () => {
    await inTenant(app, A, async () => {
      const insert = app.query(
        `INSERT INTO grammar (id, tenant_id, editype, message_type, version, status, body, checksum)
         VALUES ($1, NULL, 'x12', '850', 1, 'draft', '{}', 'c')`,
        [randomUUID()],
      );
      expect(await sqlState(insert)).toBe(RLS_VIOLATION);
    });
    await inTenant(app, A, async () => {
      const update = await app.query("UPDATE grammar SET checksum = 'x' WHERE id = $1", [
        SHARED_GRAMMAR_ID,
      ]);
      expect(update.rowCount).toBe(0);
      const move = await app.query('UPDATE grammar SET tenant_id = $1 WHERE id = $2', [
        A,
        SHARED_GRAMMAR_ID,
      ]);
      expect(move.rowCount).toBe(0);
      const del = await app.query('DELETE FROM grammar WHERE id = $1', [SHARED_GRAMMAR_ID]);
      expect(del.rowCount).toBe(0);
    });
    const { rows } = await owner.query('SELECT checksum, tenant_id FROM grammar WHERE id = $1', [
      SHARED_GRAMMAR_ID,
    ]);
    expect(rows).toEqual([{ checksum: 'c', tenant_id: null }]);
  });

  it('REQ-DB-001 a tenant cannot turn its own grammar into a shared one', async () => {
    await inTenant(app, A, async () => {
      const update = app.query('UPDATE grammar SET tenant_id = NULL WHERE id = $1', [fid(1, 6)]);
      expect(await sqlState(update)).toBe(RLS_VIOLATION);
    });
  });
});

describe('WP-005 AC9 audit_event is append-only', () => {
  it('REQ-DB-001 spur_app can insert and read audit events', async () => {
    await inTenant(app, A, async () => {
      await app.query(
        `INSERT INTO audit_event (id, tenant_id, actor_id, action, entity_type, entity_id, at)
         VALUES ($1, $2, $3, 'update', 'partner', $4, now())`,
        [randomUUID(), A, SHARED_USER_ID, fid(1, 2)],
      );
      const { rows } = await app.query<{ n: number }>('SELECT count(*)::int AS n FROM audit_event');
      expect(rows[0]?.n).toBe(2);
    });
  });

  it('WP-005 AC9 audit_event rejects UPDATE and DELETE from spur_app', async () => {
    await inTenant(app, A, async () => {
      expect(await sqlState(app.query("UPDATE audit_event SET action = 'x'"))).toBe('42501');
    });
    await inTenant(app, A, async () => {
      expect(await sqlState(app.query('DELETE FROM audit_event'))).toBe('42501');
    });
  });
});

describe('WP-005 app_user is global and reached through controlled lookups (Q-004)', () => {
  it('REQ-DB-001 spur_app sees only users with a membership in the current tenant', async () => {
    await inTenant(app, A, async () => {
      const { rows } = await app.query('SELECT id FROM app_user');
      expect(rows).toEqual([{ id: SHARED_USER_ID }]);
    });
    await inTenant(app, null, async () => {
      const { rows } = await app.query('SELECT id FROM app_user');
      expect(rows).toEqual([]);
    });
  });

  it('REQ-DB-001 the security-definer lookup finds a user by OIDC subject without a tenant', async () => {
    await inTenant(app, null, async () => {
      const { rows } = await app.query('SELECT id, email FROM spur_app_user_by_oidc_subject($1)', [
        'sub-shared',
      ]);
      expect(rows).toEqual([{ id: SHARED_USER_ID, email: 'u@test' }]);
    });
  });

  it('REQ-DB-001 spur_app cannot write app_user directly', async () => {
    await inTenant(app, A, async () => {
      const insert = app.query(
        `INSERT INTO app_user (id, oidc_subject, email, name) VALUES ($1, 's', 'e', 'n')`,
        [randomUUID()],
      );
      expect(await sqlState(insert)).toBe('42501');
    });
    await inTenant(app, A, async () => {
      expect(await sqlState(app.query("UPDATE app_user SET name = 'x'"))).toBe('42501');
    });
  });
});
