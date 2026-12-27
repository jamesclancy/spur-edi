import { fileURLToPath } from 'node:url';
import { openSearchTransport } from '@spur/adapters-aws';
import { SystemClock } from '@spur/adapters-local';
import {
  loadMigrations,
  MAPPING_RECOMPILE_PAGE_SIZE,
  recordMappingRecompileCheck,
  tenantIdForSlug,
} from '@spur/db';
import { compileMapping } from '@spur/script-runtime';
import { INDEX_TEMPLATE_NAME, ISM_POLICY_ID } from '@spur/search';
import { describe, expect, inject, it } from 'vitest';
// The containers' endpoints and PostgreSQL, provided by the global setups (vitest.int.config.ts).
import type {} from '../../../../packages/adapters-aws/test/global-setup.ts';
import type {} from '../../../../packages/db/test/global-setup.ts';
import { freshDatabase, withClient } from '../../../../packages/db/test/helpers.ts';
import {
  createMigrateHandler,
  type MigrateHandlerOptions,
  openMigrateConnection,
} from '../../src/lambda/migrate.ts';
import { recompileTenantMappings } from '../../src/lambda/recompile-mappings.ts';

// WP-606 AC2: the migrate handler on the Testcontainers PostgreSQL and OpenSearch of the compose
// images. The containers have no TLS, so the test's `connect` drops the URL's TLS settings; the
// rest is the handler's own path: owner secret, spur_app password, migrations, search bootstrap.

const OWNER_ARN = 'arn:aws:secretsmanager:us-east-1:111111111111:secret:spur/test/db/owner-AbCdEf';
const APP_ARN = 'arn:aws:secretsmanager:us-east-1:111111111111:secret:spur/test/db/app-AbCdEf';

async function setup() {
  const server = inject('pg');
  const db = await freshDatabase();
  // Aurora's master user (spur_owner there) may create roles and administers the spur_app it
  // creates; the local init script's spur_owner may not, so the superuser grants the same here.
  await withClient(
    {
      host: server.host,
      port: server.port,
      database: 'postgres',
      user: 'postgres',
      password: server.superuserPassword,
    },
    async (admin) => {
      await admin.query('ALTER ROLE spur_owner CREATEROLE');
      await admin.query('GRANT spur_app TO spur_owner WITH ADMIN OPTION, INHERIT FALSE, SET FALSE');
    },
  );
  const secret = (username: string, password: string) =>
    JSON.stringify({ username, password, port: server.port, dbname: db.name });
  const secrets = {
    send: async (command: { input: { SecretId: string } }) => ({
      SecretString:
        command.input.SecretId === OWNER_ARN
          ? secret('spur_owner', server.ownerPassword)
          : // The run's own spur_app password: set again, so the other tests keep logging in.
            secret('spur_app', server.appPassword),
    }),
  } as unknown as NonNullable<MigrateHandlerOptions['secrets']>;
  const handler = createMigrateHandler(
    {
      SPUR_RUNTIME: 'aws',
      SPUR_AWS_REGION: 'us-east-1',
      SPUR_OPENSEARCH_URL: 'https://search.spur.invalid',
      SPUR_DATABASE_OWNER_SECRET_ARN: OWNER_ARN,
      SPUR_DATABASE_APP_SECRET_ARN: APP_ARN,
      SPUR_DATABASE_HOST: server.host,
      // The committed bundle: node-postgres reads it when it parses the URL (the test drops TLS).
      SPUR_DATABASE_CA_FILE: fileURLToPath(
        new URL('../../../../infra/cdk/certs/database-ca.pem', import.meta.url),
      ),
    },
    {
      secrets,
      connect: ({ connectionString }) =>
        openMigrateConnection({ connectionString: connectionString.split('?')[0] ?? '' }),
      transport: openSearchTransport(inject('opensearchUrl')),
      // A fresh container creates the ISM policy index on the first write, which can be slow.
      search: { replicas: 0, policyTimeoutMs: 60_000 },
      logger: { info: () => undefined, warn: () => undefined, error: () => undefined },
    },
  );
  return { db, handler, server };
}

describe('migrate Lambda on PostgreSQL and OpenSearch (WP-606 AC2)', () => {
  it('REQ-DB-007 AC2 migrates an empty database, bootstraps the index, and a second invocation is a no-op', async () => {
    const { db, handler } = await setup();
    const all = loadMigrations().map((m) => m.id);

    const first = await handler({ command: 'migrate' });
    expect(first.applied).toEqual(all);
    expect(first.search).toEqual({ indexTemplate: INDEX_TEMPLATE_NAME, ismPolicy: ISM_POLICY_ID });

    const second = await handler({ command: 'migrate' });
    expect(second.applied).toEqual([]);

    // Applied once each, as spur_owner.
    const rows = await withClient(db.owner, async (c) => {
      const { rows } = await c.query<{ id: string }>(
        'SELECT id FROM spur_meta.migration ORDER BY id',
      );
      return rows.map((r) => r.id);
    });
    expect(rows).toEqual([...all].sort());

    // spur_app logs in with the secret's password and cannot bypass row-level security.
    const flags = await withClient(db.app, async (c) => {
      const { rows } = await c.query<{ rolbypassrls: boolean; rolsuper: boolean }>(
        "SELECT rolbypassrls, rolsuper FROM pg_roles WHERE rolname = 'spur_app'",
      );
      return rows[0];
    });
    expect(flags).toEqual({ rolbypassrls: false, rolsuper: false });

    // The template and the policy are installed.
    const search = openSearchTransport(inject('opensearchUrl'));
    for (const path of [
      `/_index_template/${INDEX_TEMPLATE_NAME}`,
      `/_plugins/_ism/policies/${ISM_POLICY_ID}`,
    ]) {
      const { statusCode } = await search.request({ method: 'GET', path }, { ignore: [404] });
      expect({ path, statusCode }).toEqual({ path, statusCode: 200 });
    }
  });
  it('REQ-SEC-001 AC2 fails when spur_app is, through another role, a member of a BYPASSRLS role', async () => {
    const { handler, server } = await setup();
    const admin = {
      host: server.host,
      port: server.port,
      database: 'postgres',
      user: 'postgres',
      password: server.superuserPassword,
    };
    // spur_app -> b606_mid -> b606_bypass (BYPASSRLS). Membership alone does not pass the
    // attribute on, so the other tests that log in as spur_app are not affected meanwhile.
    await withClient(admin, async (c) => {
      await c.query('CREATE ROLE b606_bypass NOLOGIN BYPASSRLS');
      await c.query('CREATE ROLE b606_mid NOLOGIN');
      await c.query('GRANT b606_bypass TO b606_mid');
      await c.query('GRANT b606_mid TO spur_app');
    });
    try {
      await expect(handler({ command: 'migrate' })).rejects.toMatchObject({
        code: 'INTERNAL',
        details: { memberOf: ['b606_bypass'] },
      });
    } finally {
      await withClient(admin, async (c) => {
        await c.query('REVOKE b606_mid FROM spur_app');
        await c.query('DROP ROLE b606_mid');
        await c.query('DROP ROLE b606_bypass');
      });
    }
  });
  it('Q-698 WP-606b AC1 create-tenant creates the tenant on the migrated database and a repeat changes nothing', async () => {
    const { db, handler } = await setup();
    await handler({ command: 'migrate' });
    const event = {
      command: 'create-tenant',
      slug: 'holdout-d-01',
      name: 'Holdout D 01',
      adminEmail: 'nobody@example.com',
      apiKeyName: 'holdout',
    } as const;
    const first = await handler(event);
    expect(first).toEqual({
      command: 'create-tenant',
      tenantId: tenantIdForSlug('holdout-d-01'),
      slug: 'holdout-d-01',
      created: true,
      adminAssigned: false,
    });
    expect(await handler(event)).toEqual({ ...first, created: false });
    const rows = await withClient(db.owner, async (c) => {
      await c.query('BEGIN');
      await c.query("SELECT set_config('app.tenant_id', $1, true)", [first.tenantId]);
      const { rows } = await c.query<{ slug: string; actor_id: string }>(
        'SELECT t.slug, a.actor_id FROM tenant t JOIN audit_event a ON a.tenant_id = t.id',
      );
      await c.query('ROLLBACK');
      return rows;
    });
    expect(rows).toEqual([
      { slug: 'holdout-d-01', actor_id: '00000000-0000-0000-0000-000000000000' },
    ]);
  });

  it('WP-721 AC1 AC4 recompile-mappings reports the altered version only, changes no version and is audited', async () => {
    const { db, handler } = await setup();
    await handler({ command: 'migrate' });
    const create = {
      command: 'create-tenant',
      slug: 'b721-recompile',
      name: 'B721',
      adminEmail: 'nobody@example.com',
    } as const;
    const { tenantId } = await handler(create);
    const marker = 'b721-private-source-text';
    const source = (n: number) =>
      `import { defineMapping } from '@spur/mapping-sdk';\nexport default defineMapping((input) => ({ n: ${n}, m: '${marker}' }));\n`;
    const mappingId = '0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a6c';
    const ids = [1, 2, 3].map((n) => `0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5${n}`);
    const tenantTx = async <T>(
      fn: (c: Parameters<Parameters<typeof withClient>[1]>[0]) => Promise<T>,
    ) =>
      withClient(db.owner, async (c) => {
        await c.query('BEGIN');
        await c.query("SELECT set_config('app.tenant_id', $1, true)", [tenantId]);
        const out = await fn(c);
        await c.query('COMMIT');
        return out;
      });
    await tenantTx(async (c) => {
      await c.query(
        `INSERT INTO mapping (id, tenant_id, code, name, from_editype, from_message_type,
           to_editype, to_message_type) VALUES ($1, $2, 'M1', 'M', 'json', 'in', 'json', 'out')`,
        [mappingId, tenantId],
      );
      for (const [i, id] of ids.entries()) {
        const compiled = await compileMapping({ entry: { path: 'mapping.ts', source: source(i) } });
        if (!compiled.ok) throw new Error('the test source does not compile');
        // Version 2's stored script was altered after it was stored.
        const js =
          i === 1 ? `${compiled.compiledJs}\nglobalThis.ALTERED = 1;` : compiled.compiledJs;
        await c.query(
          `INSERT INTO mapping_version (id, tenant_id, mapping_id, version, source, compiled_js,
             source_map, sdk_version, source_hash, status, created_by, created_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, now())`,
          [
            id,
            tenantId,
            mappingId,
            i + 1,
            source(i),
            js,
            compiled.sourceMap,
            compiled.sdkVersion,
            compiled.sourceHash,
            i === 2 ? 'draft' : 'published',
            '00000000-0000-0000-0000-000000000000',
          ],
        );
      }
    });
    const rowsNow = () =>
      tenantTx(async (c) => {
        const { rows } = await c.query('SELECT * FROM mapping_version ORDER BY id');
        return rows;
      });
    const before = await rowsNow();

    const result = await handler({ command: 'recompile-mappings', tenantId });
    expect(result).toEqual({
      command: 'recompile-mappings',
      checked: 3,
      differing: [{ tenantId, mappingId, versionId: ids[1], reason: 'script-differs' }],
    });
    expect(await rowsNow()).toEqual(before);

    const audits = await tenantTx(async (c) => {
      const { rows } = await c.query<{
        action: string;
        entity_id: string;
        actor_id: string;
        after: unknown;
      }>(
        `SELECT action, entity_id, actor_id, after FROM audit_event
         WHERE action IN ('recompileMappings', 'flagMappingVersion') ORDER BY action`,
      );
      return rows;
    });
    const system = '00000000-0000-0000-0000-000000000000';
    expect(audits).toEqual([
      {
        action: 'flagMappingVersion',
        entity_id: ids[1],
        actor_id: system,
        after: { mappingId, version: 2, reason: 'script-differs' },
      },
      {
        action: 'recompileMappings',
        entity_id: tenantId,
        actor_id: system,
        after: { checked: 3, differing: 1 },
      },
    ]);
    expect(JSON.stringify(audits)).not.toContain(marker);
  });

  it('WP-721 AC1 the check reads every version exactly once, in pages of 50', async () => {
    const { db, handler } = await setup();
    await handler({ command: 'migrate' });
    const create = {
      command: 'create-tenant',
      slug: 'b721-pages',
      name: 'B721 pages',
      adminEmail: 'nobody@example.com',
    } as const;
    const { tenantId } = await handler(create);
    const total = 2 * MAPPING_RECOMPILE_PAGE_SIZE + 1;
    const mappingId = '0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a7d';
    await withClient(db.owner, async (c) => {
      await c.query('BEGIN');
      await c.query("SELECT set_config('app.tenant_id', $1, true)", [tenantId]);
      await c.query(
        `INSERT INTO mapping (id, tenant_id, code, name, from_editype, from_message_type,
           to_editype, to_message_type) VALUES ($1, $2, 'M1', 'M', 'json', 'in', 'json', 'out')`,
        [mappingId, tenantId],
      );
      // Drafts with no script whose (fake) compile fails: each matches, so only reads count.
      await c.query(
        `INSERT INTO mapping_version (id, tenant_id, mapping_id, version, source, compiled_js,
           source_map, sdk_version, source_hash, status, created_by, created_at)
         SELECT gen_random_uuid(), $1, $2, n, 'source ' || n, NULL, NULL, '1', 'h', 'draft',
           '00000000-0000-0000-0000-000000000000', now()
         FROM generate_series(1, $3::int) AS n`,
        [tenantId, mappingId, total],
      );
      await c.query('COMMIT');
    });
    const { host, port, database, password } = db.owner;
    const session = await openMigrateConnection({
      connectionString: `postgres://spur_owner:${encodeURIComponent(String(password))}@${host}:${port}/${database}`,
    });
    try {
      const sessionDb = session.db;
      if (sessionDb === undefined) throw new Error('no database client');
      let transactions = 0;
      const counted = {
        transaction: ((fn: Parameters<typeof sessionDb.transaction>[0]) => {
          transactions += 1;
          return sessionDb.transaction(fn);
        }) as typeof sessionDb.transaction,
      };
      const sources: string[] = [];
      const report = await recompileTenantMappings(counted, tenantId, {
        clock: new SystemClock(),
        compile: async (source) => {
          sources.push(source);
          return { ok: false, diagnostics: [] };
        },
      });
      expect(MAPPING_RECOMPILE_PAGE_SIZE).toBe(50);
      expect(report).toEqual({ checked: total, differing: [] });
      expect(sources).toHaveLength(total);
      expect(new Set(sources).size).toBe(total);
      // Three page reads (50, 50, 1) and the audit transaction.
      expect(transactions).toBe(4);

      // More flags than one statement's bind parameters allow (9 per row) still record.
      const many = Array.from({ length: 7_500 }, (_, i) => ({
        mappingId,
        versionId: `0190a1b2-c3d4-7e5f-8a9b-${i.toString(16).padStart(12, '0')}`,
        version: i + 1,
        reason: 'script-differs' as const,
      }));
      await recordMappingRecompileCheck(
        sessionDb,
        tenantId,
        { checked: many.length, flags: many },
        { clock: new SystemClock() },
      );
      const flagged = await withClient(db.owner, async (c) => {
        await c.query('BEGIN');
        await c.query("SELECT set_config('app.tenant_id', $1, true)", [tenantId]);
        const { rows } = await c.query<{ n: string }>(
          "SELECT count(*) AS n FROM audit_event WHERE action = 'flagMappingVersion'",
        );
        await c.query('ROLLBACK');
        return Number(rows[0]?.n);
      });
      expect(flagged).toBe(many.length);
    } finally {
      await session.close();
    }
  });

  it('WP-721 recompile-mappings refuses a tenant that does not exist with NOT_FOUND', async () => {
    const { handler } = await setup();
    await handler({ command: 'migrate' });
    await expect(
      handler({ command: 'recompile-mappings', tenantId: '0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a8e' }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });
});
