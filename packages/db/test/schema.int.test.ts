import { readFileSync } from 'node:fs';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { connect, migratedDatabase } from './helpers.ts';

interface ExpectedColumn {
  type: string;
  nullable: boolean;
  default: string | null;
}
interface ExpectedTable {
  columns: Record<string, ExpectedColumn>;
  primaryKey: string[] | null;
  unique: string[][];
  checks: Record<string, string[]>;
}
const expected = JSON.parse(
  readFileSync(new URL('./fixtures/section-7-schema.json', import.meta.url), 'utf8'),
) as { tables: Record<string, ExpectedTable>; tenantScopeKeys: string[] };

const TYPE_NAMES: Record<string, string> = {
  uuid: 'uuid',
  text: 'text',
  jsonb: 'jsonb',
  timestamptz: 'timestamptz',
  int4: 'int',
  bool: 'bool',
  _text: 'text[]',
};

/** Drops the type cast: `''::text` -> `''`. */
const normalizeDefault = (value: string | null) =>
  value === null ? null : value.replace(/::[\w ]+$/, '');

let owner: pg.Client;

beforeAll(async () => {
  owner = await connect((await migratedDatabase()).owner);
});
afterAll(async () => {
  await owner?.end();
});

async function constraints(contype: 'p' | 'u' | 'c') {
  const { rows } = await owner.query<{ table: string; columns: string[]; def: string }>(
    `SELECT c.relname AS table,
            array(SELECT a.attname FROM unnest(k.conkey) WITH ORDINALITY u(n, i)
                  JOIN pg_attribute a ON a.attrelid = k.conrelid AND a.attnum = u.n
                  ORDER BY u.i)::text[] AS columns,
            pg_get_constraintdef(k.oid) AS def
       FROM pg_constraint k JOIN pg_class c ON c.oid = k.conrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND k.contype = $1`,
    [contype],
  );
  return rows;
}

describe('WP-005 AC1 schema matches section 7', () => {
  it('WP-005 AC1 REQ-DB-001 every table of section 7 exists and nothing else', async () => {
    const { rows } = await owner.query<{ table_name: string }>(
      `SELECT table_name FROM information_schema.tables
        WHERE table_schema = 'public' AND table_type = 'BASE TABLE' ORDER BY 1`,
    );
    expect(rows.map((r) => r.table_name)).toEqual(Object.keys(expected.tables).sort());
  });

  it('WP-005 AC1 every column has the section 7 name, type, nullability and default', async () => {
    const { rows } = await owner.query<{
      table_name: string;
      column_name: string;
      udt_name: string;
      is_nullable: string;
      column_default: string | null;
    }>(
      `SELECT table_name, column_name, udt_name, is_nullable, column_default
         FROM information_schema.columns WHERE table_schema = 'public'`,
    );
    const actual: Record<string, Record<string, ExpectedColumn>> = {};
    for (const r of rows) {
      actual[r.table_name] ??= {};
      (actual[r.table_name] as Record<string, ExpectedColumn>)[r.column_name] = {
        type: TYPE_NAMES[r.udt_name] ?? r.udt_name,
        nullable: r.is_nullable === 'YES',
        default: normalizeDefault(r.column_default),
      };
    }
    const want = Object.fromEntries(
      Object.entries(expected.tables).map(([t, def]) => [t, def.columns]),
    );
    expect(actual).toEqual(want);
  });

  it('WP-005 AC1 primary keys match section 7', async () => {
    const actual = Object.fromEntries((await constraints('p')).map((r) => [r.table, r.columns]));
    const want = Object.fromEntries(
      Object.entries(expected.tables)
        .filter(([, def]) => def.primaryKey !== null)
        .map(([t, def]) => [t, def.primaryKey]),
    );
    expect(actual).toEqual(want);
  });

  it('WP-005 AC1 unique constraints are those of section 7 plus the tenant-scope keys', async () => {
    const actual = (await constraints('u')).map((r) => `${r.table}(${r.columns.join(',')})`).sort();
    const want = [
      ...Object.entries(expected.tables).flatMap(([t, def]) =>
        def.unique.map((cols) => `${t}(${cols.join(',')})`),
      ),
      ...expected.tenantScopeKeys.map((t) => `${t}(tenant_id,id)`),
    ].sort();
    expect(actual).toEqual(want);
  });

  it('WP-005 AC1 shared grammars are unique too (nulls not distinct)', async () => {
    const grammarKey = (await constraints('u')).find((r) => r.table === 'grammar');
    expect(grammarKey?.def).toContain('NULLS NOT DISTINCT');
  });

  it('WP-005 AC1 REQ-DB-004 CR-032 check constraints list exactly the section 7 values', async () => {
    const actual: Record<string, Record<string, string[]>> = {};
    for (const r of await constraints('c')) {
      // CR-032: a lower bound, such as `CHECK ((ack_sla_minutes > 0))`, is listed as `["> 0"]`.
      const bound = r.def.match(/^CHECK \(\((\w+) > (-?\d+)\)\)$/);
      if (bound) {
        actual[r.table] ??= {};
        (actual[r.table] as Record<string, string[]>)[bound[1] as string] = [`> ${bound[2]}`];
        continue;
      }
      // CR-090: `scope IS NULL OR role IN (...)` is listed under `scope` with the roles allowed.
      const nullable = r.def.match(/^CHECK \(\(\((\w+) IS NULL\) OR /);
      if (nullable) {
        actual[r.table] ??= {};
        (actual[r.table] as Record<string, string[]>)[nullable[1] as string] = [
          ...r.def.matchAll(/'([^']*)'/g),
        ].map((m) => m[1] as string);
        continue;
      }
      const column = r.def.match(/\((\w+) = ANY|\(\((\w+) = ANY/);
      const name = column?.[1] ?? column?.[2] ?? r.def;
      actual[r.table] ??= {};
      (actual[r.table] as Record<string, string[]>)[name] = [...r.def.matchAll(/'([^']*)'/g)].map(
        (m) => m[1] as string,
      );
    }
    const want = Object.fromEntries(
      Object.entries(expected.tables)
        .filter(([, def]) => Object.keys(def.checks).length > 0)
        .map(([t, def]) => [t, def.checks]),
    );
    expect(actual).toEqual(want);
  });

  it('WP-005 AC1 REQ-SEC-001 every *_id column naming a table has a foreign key', async () => {
    const { rows } = await owner.query<{ table: string; column: string }>(
      `SELECT c.relname AS table, a.attname AS column
         FROM pg_constraint k JOIN pg_class c ON c.oid = k.conrelid
         JOIN pg_namespace n ON n.oid = c.relnamespace
         JOIN pg_attribute a ON a.attrelid = k.conrelid AND a.attnum = ANY (k.conkey)
        WHERE n.nspname = 'public' AND k.contype = 'f'`,
    );
    const withFk = new Set(rows.map((r) => `${r.table}.${r.column}`));
    // `actor_id` and `entity_id` name no table; every other *_id column references one.
    const exempt = new Set(['audit_event.actor_id', 'audit_event.entity_id']);
    const missing = Object.entries(expected.tables).flatMap(([t, def]) =>
      Object.keys(def.columns)
        .filter((c) => c.endsWith('_id') && !exempt.has(`${t}.${c}`))
        .filter((c) => !withFk.has(`${t}.${c}`))
        .map((c) => `${t}.${c}`),
    );
    expect(missing).toEqual([]);
  });
});

describe('WP-005 AC11 no secret columns', () => {
  it('WP-005 AC11 REQ-DB-006 WP-809 AC1 secret-related columns: channel.secret_ref, invitation.token_hash, tenant_email_domain.txt_token', async () => {
    const { rows } = await owner.query<{ c: string }>(
      `SELECT table_name || '.' || column_name AS c FROM information_schema.columns
        WHERE table_schema = 'public'
          AND column_name ~* '(secret|password|passwd|token|credential|private|raw)' ORDER BY 1`,
    );
    // CR-089: an invitation keeps the hash of its token, never the token (REQ-SEC-014).
    // CR-091: a domain claim keeps its public TXT value; no provider column holds a client
    // secret, which goes to the identity service only (REQ-SEC-003).
    expect(rows.map((r) => r.c)).toEqual([
      'channel.secret_ref',
      'invitation.token_hash',
      'tenant_email_domain.txt_token',
    ]);
  });

  it('WP-005 AC11 REQ-SEC-005 api_key stores only key_hash, no raw key column', async () => {
    const { rows } = await owner.query<{ column_name: string }>(
      `SELECT column_name FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'api_key' AND column_name LIKE '%key%'`,
    );
    expect(rows.map((r) => r.column_name)).toEqual(['key_hash']);
  });
});
