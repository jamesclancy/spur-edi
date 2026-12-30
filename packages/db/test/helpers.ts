import { randomBytes } from 'node:crypto';
import pg from 'pg';
import { inject } from 'vitest';
import { migrateUp } from '../src/migrate.ts';

export interface TestDatabase {
  name: string;
  owner: pg.ClientConfig;
  app: pg.ClientConfig;
}

/** Creates an empty database owned by spur_owner, as the WP-002 init script does for `spur`. */
export async function freshDatabase(): Promise<TestDatabase> {
  const server = inject('pg');
  const name = `spur_test_${randomBytes(6).toString('hex')}`;
  const base = { host: server.host, port: server.port, database: name };
  const admin = new pg.Client({
    ...base,
    database: 'postgres',
    user: 'postgres',
    password: server.superuserPassword,
  });
  await admin.connect();
  try {
    await admin.query(`CREATE DATABASE ${name} OWNER spur_owner`);
  } finally {
    await admin.end();
  }
  return {
    name,
    owner: { ...base, user: 'spur_owner', password: server.ownerPassword },
    app: { ...base, user: 'spur_app', password: server.appPassword },
  };
}

export async function connect(config: pg.ClientConfig): Promise<pg.Client> {
  const client = new pg.Client(config);
  await client.connect();
  return client;
}

export async function withClient<T>(
  config: pg.ClientConfig,
  fn: (client: pg.Client) => Promise<T>,
): Promise<T> {
  const client = await connect(config);
  try {
    return await fn(client);
  } finally {
    await client.end();
  }
}

/** A fresh database with every migration applied. */
export async function migratedDatabase(): Promise<TestDatabase> {
  const db = await freshDatabase();
  await withClient(db.owner, (c) => migrateUp(c));
  return db;
}

/**
 * Runs `fn` in a transaction with `app.tenant_id` set (or left unset for null) and rolls back,
 * so a test never changes the shared fixture data.
 */
export async function inTenant<T>(
  client: pg.Client,
  tenantId: string | null,
  fn: () => Promise<T>,
): Promise<T> {
  await client.query('BEGIN');
  try {
    if (tenantId !== null) {
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [tenantId]);
    }
    return await fn();
  } finally {
    await client.query('ROLLBACK');
  }
}

/** The SQLSTATE of the rejection, or 'none' when the promise resolved. */
export async function sqlState(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
    return 'none';
  } catch (error) {
    return (error as { code?: string }).code ?? 'unknown';
  }
}

/** Tables that have a `tenant_id` column, read from the catalogue. */
export async function tenantTables(client: pg.Client): Promise<string[]> {
  const { rows } = await client.query<{ table_name: string }>(
    `SELECT table_name FROM information_schema.columns
     WHERE table_schema = 'public' AND column_name = 'tenant_id' ORDER BY table_name`,
  );
  return rows.map((r) => r.table_name);
}

/**
 * A schema dump from the catalogue: tables and columns, constraints, indexes, RLS flags,
 * policies, grants, functions and triggers, in a stable order.
 */
export async function dumpSchema(client: pg.Client): Promise<string> {
  const queries = [
    `SELECT table_schema, table_name, column_name, data_type, udt_name, is_nullable, column_default
       FROM information_schema.columns WHERE table_schema IN ('public', 'spur_meta')
       ORDER BY 1, 2, 3`,
    `SELECT n.nspname, c.relname, k.conname, pg_get_constraintdef(k.oid) AS def
       FROM pg_constraint k JOIN pg_class c ON c.oid = k.conrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname IN ('public', 'spur_meta') ORDER BY 1, 2, 3`,
    `SELECT schemaname, tablename, indexname, indexdef FROM pg_indexes
       WHERE schemaname IN ('public', 'spur_meta') ORDER BY 1, 2, 3`,
    `SELECT c.relname, c.relrowsecurity, c.relforcerowsecurity, c.relacl::text
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname IN ('public', 'spur_meta') AND c.relkind = 'r' ORDER BY 1`,
    `SELECT tablename, policyname, permissive, roles::text, cmd, qual, with_check
       FROM pg_policies WHERE schemaname = 'public' ORDER BY 1, 2`,
    `SELECT p.proname, pg_get_functiondef(p.oid) AS def, p.proacl::text
       FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
       WHERE n.nspname = 'public' ORDER BY 1`,
    `SELECT tgname, tgrelid::regclass::text, pg_get_triggerdef(oid) AS def
       FROM pg_trigger WHERE NOT tgisinternal ORDER BY 1`,
    `SELECT nspname, nspacl::text FROM pg_namespace WHERE nspname IN ('public', 'spur_meta')
       ORDER BY 1`,
  ];
  const parts: string[] = [];
  for (const q of queries) parts.push(JSON.stringify((await client.query(q)).rows));
  return parts.join('\n');
}

export const SHARED_USER_ID = '0194aaaa-0000-7000-8000-000000000001';
export const SHARED_GRAMMAR_ID = '0194aaaa-0000-7000-8000-000000000002';

/** Deterministic id of fixture row `n` of tenant `k` (1 or 2). */
export const fid = (k: 1 | 2, n: number) =>
  `0194aaaa-0000-7000-8${k}00-${n.toString().padStart(12, '0')}`;

export const tenantId = (k: 1 | 2) => fid(k, 0);

/**
 * Inserts, as spur_owner, a shared user and a shared grammar, then one row in every tenant table
 * for tenants 1 and 2. Every tenant row is inserted under that tenant's `app.tenant_id`.
 */
export async function insertFixtureGraph(owner: pg.Client): Promise<void> {
  await owner.query(
    `INSERT INTO app_user (id, oidc_subject, email, name) VALUES ($1, 'sub-shared', 'u@test', 'U')`,
    [SHARED_USER_ID],
  );
  await owner.query(
    `INSERT INTO grammar (id, tenant_id, editype, message_type, version, status, body, checksum)
     VALUES ($1, NULL, 'edifact', 'ORDERS', 1, 'published', '{}', 'c')`,
    [SHARED_GRAMMAR_ID],
  );
  for (const k of [1, 2] as const) {
    const t = tenantId(k);
    const id = (n: number) => fid(k, n);
    await owner.query('BEGIN');
    await owner.query("SELECT set_config('app.tenant_id', $1, true)", [t]);
    const run = (text: string, params: unknown[]) => owner.query(text, params);
    await run(
      `INSERT INTO tenant (id, slug, name, settings, created_at) VALUES ($1, $2, $2, '{}', now())`,
      [t, `t${k}`],
    );
    await run(`INSERT INTO membership (tenant_id, user_id, role) VALUES ($1, $2, 'admin')`, [
      t,
      SHARED_USER_ID,
    ]);
    await run(
      `INSERT INTO api_key (id, tenant_id, name, key_hash, scopes, created_by)
       VALUES ($1, $2, 'k', 'scrypt$x', '{viewer}', $3)`,
      [id(1), t, SHARED_USER_ID],
    );
    await run(
      `INSERT INTO partner (id, tenant_id, code, name, is_self, active, ack_sla_minutes, attributes)
       VALUES ($1, $2, 'P', 'P', false, true, 60, '{}')`,
      [id(2), t],
    );
    await run(
      `INSERT INTO partner_identifier (id, tenant_id, partner_id, standard, qualifier, value)
       VALUES ($1, $2, $3, 'edifact', '14', 'v')`,
      [id(3), t, id(2)],
    );
    await run(`INSERT INTO partner_group (id, tenant_id, code, name) VALUES ($1, $2, 'G', 'G')`, [
      id(4),
      t,
    ]);
    await run(
      `INSERT INTO partner_group_member (tenant_id, group_id, partner_id) VALUES ($1, $2, $3)`,
      [t, id(4), id(2)],
    );
    await run(
      `INSERT INTO envelope_profile (id, tenant_id, partner_id, editype, settings)
       VALUES ($1, $2, $3, 'edifact', '{}')`,
      [id(5), t, id(2)],
    );
    await run(
      `INSERT INTO grammar (id, tenant_id, editype, message_type, version, status, extends_id, body, checksum)
       VALUES ($1, $2, 'edifact', 'ORDERS', 1, 'draft', $3, '{}', 'c')`,
      [id(6), t, SHARED_GRAMMAR_ID],
    );
    await run(
      `INSERT INTO mapping (id, tenant_id, code, name, from_editype, from_message_type, to_editype, to_message_type)
       VALUES ($1, $2, 'M', 'M', 'edifact', 'ORDERS', 'json', 'order')`,
      [id(7), t],
    );
    await run(
      `INSERT INTO mapping_version (id, tenant_id, mapping_id, version, source, sdk_version, source_hash, status, created_by, created_at)
       VALUES ($1, $2, $3, 1, 's', '1.0.0', 'h', 'draft', $4, now())`,
      [id(8), t, id(7), SHARED_USER_ID],
    );
    await run('UPDATE mapping SET current_version_id = $1 WHERE id = $2', [id(8), id(7)]);
    await run(
      `INSERT INTO mapping_test_case (id, tenant_id, mapping_id, name, input_blob_key, ctx_fixture, expected_blob_key)
       VALUES ($1, $2, $3, 'c', 'in', '{}', 'out')`,
      [id(9), t, id(7)],
    );
    await run(
      `INSERT INTO translation_rule (id, tenant_id, from_editype, from_message_type, from_partner_id, to_group_id, mapping_id, pinned_version_id, active)
       VALUES ($1, $2, 'edifact', 'ORDERS', $3, $4, $5, $6, true)`,
      [id(10), t, id(2), id(4), id(7), id(8)],
    );
    await run(
      `INSERT INTO code_list (id, tenant_id, code, name, columns, updated_at)
       VALUES ($1, $2, 'L', 'L', '{a}', now())`,
      [id(11), t],
    );
    await run(
      `INSERT INTO code_list_entry (tenant_id, list_id, key, values) VALUES ($1, $2, 'k', '{"a":"1"}')`,
      [t, id(11)],
    );
    await run(
      `INSERT INTO channel (id, tenant_id, code, name, direction, type, settings, timezone, archive, active)
       VALUES ($1, $2, 'C', 'C', 'out', 'sftp', '{}', 'UTC', false, true)`,
      [id(12), t],
    );
    await run(
      `INSERT INTO route (id, tenant_id, code, name, mode, active, settings)
       VALUES ($1, $2, 'R', 'R', 'translate', true, '{}')`,
      [id(13), t],
    );
    await run(
      `INSERT INTO route_inbound (id, tenant_id, route_id, channel_id, editype, unknown_partner_policy, seq)
       VALUES ($1, $2, $3, $4, 'edifact', 'error', 1)`,
      [id(14), t, id(13), id(12)],
    );
    await run(
      `INSERT INTO route_outbound (id, tenant_id, route_id, channel_id, to_partner_id, envelope_profile_id, merge_policy, seq)
       VALUES ($1, $2, $3, $4, $5, $6, '{}', 1)`,
      [id(15), t, id(13), id(12), id(2), id(5)],
    );
    await run(
      `INSERT INTO audit_event (id, tenant_id, actor_id, action, entity_type, entity_id, after, at)
       VALUES ($1, $2, $3, 'create', 'partner', $4, '{}', now())`,
      [id(16), t, SHARED_USER_ID, id(2)],
    );
    await run(
      `INSERT INTO config_bundle (id, tenant_id, version, manifest, blob_key, source_env, created_by, created_at)
       VALUES ($1, $2, 1, '{}', 'b', 'dev', $3, now())`,
      [id(17), t, SHARED_USER_ID],
    );
    await run(
      `INSERT INTO config_snapshot (tenant_id, version, blob_key, checksum, created_at)
       VALUES ($1, 1, 'b', 'c', now())`,
      [t],
    );
    // CR-089 (WP-804): a pending invitation.
    await run(
      `INSERT INTO invitation (id, tenant_id, email, role, token_hash, invited_by, created_at, expires_at)
       VALUES ($1, $2, 'new@test', 'viewer', $3, $4, now(), now() + interval '7 days')`,
      [id(18), t, `hash-${k}`, SHARED_USER_ID],
    );
    // CR-091 (WP-809): a provider and one claimed domain.
    await run(
      `INSERT INTO tenant_identity_provider (tenant_id, name, type, enabled, created_at, updated_at)
       VALUES ($1, $2, 'oidc', true, now(), now())`,
      [t, `spur-fixture-${k}`],
    );
    await run(
      `INSERT INTO tenant_email_domain (domain, tenant_id, txt_token, created_at)
       VALUES ('fixture.example', $1, $2, now())`,
      [t, `txt-${k}`],
    );
    await owner.query('COMMIT');
  }
}
