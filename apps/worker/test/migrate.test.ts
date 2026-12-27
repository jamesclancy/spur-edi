// WP-606 deliverable 1: the `migrate` Lambda handler, with a fake secret reader, a fake database
// session and a fake OpenSearch transport. The integration test runs it on real containers.

import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { OpenSearchTransport } from '@spur/adapters-aws';
import type { CreateTenantInput, CreateTenantResult, StoredMappingVersion } from '@spur/db';
import { type Migration, sha256 } from '@spur/db';
import { type CompileResult, SDK_VERSION } from '@spur/script-runtime';
import { INDEX_TEMPLATE_NAME, ISM_POLICY_ID } from '@spur/search';
import { afterAll, describe, expect, it } from 'vitest';
import {
  createMigrateHandler,
  type MigrateConnection,
  type MigrateHandlerOptions,
  scramSha256Verifier,
} from '../src/lambda/migrate.ts';
import { type RecompileMappingsReport, recompileReason } from '../src/lambda/recompile-mappings.ts';

const REGION = 'us-east-1';
const OWNER_ARN = 'arn:aws:secretsmanager:us-east-1:111111111111:secret:spur/test/db/owner-AbCdEf';
const APP_ARN = 'arn:aws:secretsmanager:us-east-1:111111111111:secret:spur/test/db/app-AbCdEf';
const HOST = 'spur-test-db.cluster-abc.us-east-1.rds.amazonaws.com';

// node-postgres reads the CA file when it parses the URL, so it has to exist.
const caDir = mkdtempSync(join(tmpdir(), 'b606-migrate-'));
const CA_FILE = join(caDir, 'database-ca.pem');
writeFileSync(CA_FILE, '-----BEGIN CERTIFICATE-----\n-----END CERTIFICATE-----\n');
afterAll(() => rmSync(caDir, { recursive: true, force: true }));

const ENV: Record<string, string> = {
  SPUR_RUNTIME: 'aws',
  SPUR_AWS_REGION: REGION,
  SPUR_OPENSEARCH_URL: 'https://search-spur-test.us-east-1.es.amazonaws.com',
  SPUR_DATABASE_OWNER_SECRET_ARN: OWNER_ARN,
  SPUR_DATABASE_APP_SECRET_ARN: APP_ARN,
  SPUR_DATABASE_HOST: HOST,
  SPUR_DATABASE_CA_FILE: CA_FILE,
};

const migration = (id: string): Migration => {
  const sql = `CREATE TABLE t_${id} ()`;
  return { id, sql, checksum: sha256(sql) };
};
const MIGRATIONS = [migration('0000_first'), migration('0001_second')];

/** Fresh random values per test, with characters a URL must escape. */
const password = () => `${randomBytes(12).toString('base64url')}/+:@`;

function fakeSecrets(secrets: Record<string, { username: string; password: string }>) {
  const reads: string[] = [];
  return {
    reads,
    client: {
      send: async (command: { input: { SecretId: string } }) => {
        reads.push(command.input.SecretId);
        const secret = secrets[command.input.SecretId];
        if (secret === undefined) throw Object.assign(new Error('nope'), { name: 'NotFound' });
        return { SecretString: JSON.stringify({ ...secret, port: 5432, dbname: 'spur' }) };
      },
    } as unknown as NonNullable<MigrateHandlerOptions['secrets']>,
  };
}

/** Just enough of PostgreSQL for `migrateUp` and the role statements. */
/** What the privilege query answers for spur_app: its attributes and the risky roles it is in. */
interface RoleFlags {
  rolsuper: boolean;
  rolbypassrls: boolean;
  rolcreaterole: boolean;
  risky: string[];
}
const CLEAN: RoleFlags = { rolsuper: false, rolbypassrls: false, rolcreaterole: false, risky: [] };

function fakeDatabase(roleFlags: RoleFlags = CLEAN) {
  const applied = new Map<string, string>();
  const statements: string[] = [];
  const connections: { connectionString: string; ssl?: true }[] = [];
  let closed = 0;
  const client = {
    query: async (text: string, params: unknown[] = []) => {
      statements.push(text);
      if (text.startsWith('SELECT id, checksum, applied_at FROM spur_meta.migration')) {
        return {
          rows: [...applied].map(([id, checksum]) => ({ id, checksum, applied_at: new Date(0) })),
        };
      }
      if (text.startsWith('INSERT INTO spur_meta.migration')) {
        applied.set(String(params[0]), String(params[1]));
      }
      if (text.includes('FROM pg_roles')) return { rows: [roleFlags] };
      if (text.includes("to_regclass('spur_meta.migration')")) return { rows: [{ present: true }] };
      return { rows: [] };
    },
  };
  const connect = async (config: { connectionString: string; ssl?: true }) => {
    connections.push(config);
    return {
      client,
      close: async () => {
        closed += 1;
      },
    } as MigrateConnection;
  };
  return { applied, statements, connections, connect, closed: () => closed };
}

/** The index template and ISM policy endpoints, as OpenSearch answers them. */
function fakeSearch() {
  const store = new Map<string, Record<string, unknown>>();
  const transport: OpenSearchTransport = {
    request: async ({ method, path, body }) => {
      if (method === 'PUT') {
        store.set(path, body ?? {});
        return { statusCode: 200, body: {} };
      }
      if (method === 'GET') {
        return store.has(path)
          ? { statusCode: 200, body: { _seq_no: 1, _primary_term: 1, ...store.get(path) } }
          : { statusCode: 404, body: {} };
      }
      return { statusCode: 400, body: {} };
    },
  };
  return { store, transport };
}

function setup(overrides: { appUser?: string; roleFlags?: RoleFlags } = {}) {
  const ownerPassword = password();
  const appPassword = password();
  // New ARNs per test: databaseUrlFromSecret keeps one URL per secret and host.
  const suffix = randomBytes(4).toString('hex');
  const ownerArn = `${OWNER_ARN}${suffix}`;
  const appArn = `${APP_ARN}${suffix}`;
  const env = {
    ...ENV,
    SPUR_DATABASE_OWNER_SECRET_ARN: ownerArn,
    SPUR_DATABASE_APP_SECRET_ARN: appArn,
  };
  const secrets = fakeSecrets({
    [ownerArn]: { username: 'spur_owner', password: ownerPassword },
    [appArn]: { username: overrides.appUser ?? 'spur_app', password: appPassword },
  });
  const database = fakeDatabase(overrides.roleFlags);
  const search = fakeSearch();
  const lines: string[] = [];
  const line = (level: string) => (message: string, data?: Record<string, unknown>) => {
    lines.push(JSON.stringify({ level, message, ...data }));
  };
  const options: MigrateHandlerOptions = {
    logger: { info: line('info'), warn: line('warn'), error: line('error') },
    secrets: secrets.client,
    connect: database.connect,
    transport: search.transport,
    migrations: MIGRATIONS,
  };
  return {
    env,
    ownerArn,
    appArn,
    ownerPassword,
    appPassword,
    secrets,
    database,
    search,
    lines,
    options,
  };
}

describe('migrate Lambda (WP-606 deliverable 1)', () => {
  it('REQ-DB-007 Q-692 AC1 applies pending migrations once, a second run applies nothing, and installs the index template and ISM policy', async () => {
    const t = setup();
    const handler = createMigrateHandler(t.env, t.options);

    const first = await handler({ command: 'migrate' });
    expect(first).toEqual({
      command: 'migrate',
      applied: ['0000_first', '0001_second'],
      search: { indexTemplate: INDEX_TEMPLATE_NAME, ismPolicy: ISM_POLICY_ID },
    });
    expect([...t.search.store.keys()].sort()).toEqual([
      `/_index_template/${INDEX_TEMPLATE_NAME}`,
      `/_plugins/_ism/policies/${ISM_POLICY_ID}`,
    ]);

    const second = await handler({});
    expect(second.applied).toEqual([]);
    expect([...t.database.applied.keys()]).toEqual(['0000_first', '0001_second']);
    // One session per invocation, closed each time; the advisory lock needs one session.
    expect(t.database.closed()).toBe(2);
  });

  it('REQ-DB-007 Q-692 AC1 connects as the owner to the cluster writer with verify-full and the CA file', async () => {
    const t = setup();
    await createMigrateHandler(t.env, t.options)(undefined);
    const [config] = t.database.connections;
    expect(config?.ssl).toBe(true);
    const url = new URL(config?.connectionString ?? '');
    expect(url.username).toBe('spur_owner');
    expect(url.hostname).toBe(HOST);
    expect(url.searchParams.get('sslmode')).toBe('verify-full');
    expect(url.searchParams.get('sslrootcert')).toBe(CA_FILE);
    expect(t.secrets.reads.sort()).toEqual([t.appArn, t.ownerArn].sort());
  });

  it('Q-692 AC1 reads both secrets again on every invocation, so a rotated app password is the one set', async () => {
    const t = setup();
    const handler = createMigrateHandler(t.env, t.options);
    await handler({});
    await handler({});
    expect(t.secrets.reads.sort()).toEqual([t.appArn, t.appArn, t.ownerArn, t.ownerArn].sort());
  });

  it('Q-692 AC1 creates spur_app if missing and sets its password from the app secret as a SCRAM verifier, before migrating', async () => {
    const t = setup();
    await createMigrateHandler(t.env, t.options)({ command: 'migrate' });
    const create = t.database.statements.findIndex((s) => s.includes('CREATE ROLE spur_app'));
    const alter = t.database.statements.findIndex((s) => s.startsWith('ALTER ROLE spur_app'));
    const firstMigration = t.database.statements.indexOf(MIGRATIONS[0]?.sql ?? '');
    expect(create).toBeGreaterThanOrEqual(0);
    expect(alter).toBeGreaterThan(create);
    expect(firstMigration).toBeGreaterThan(alter);
    const statement = t.database.statements[alter] ?? '';
    expect(statement).toMatch(
      /PASSWORD 'SCRAM-SHA-256\$4096:[A-Za-z0-9+/=]+\$[A-Za-z0-9+/=]+:[A-Za-z0-9+/=]+'$/,
    );
    // The plain password never reaches the server, where a statement log could keep it.
    expect(t.database.statements.join('\n')).not.toContain(t.appPassword);
  });

  it('Q-692 AC1 no log line contains a database URL or either password', async () => {
    const t = setup();
    await createMigrateHandler(t.env, t.options)({ command: 'migrate' });
    expect(t.lines.length).toBeGreaterThan(0);
    const all = t.lines.join('\n');
    expect(all).not.toContain(t.ownerPassword);
    expect(all).not.toContain(encodeURIComponent(t.ownerPassword));
    expect(all).not.toContain(t.appPassword);
    expect(all).not.toContain(encodeURIComponent(t.appPassword));
    expect(all).not.toMatch(/postgres(ql)?:\/\//);
    expect(all).not.toContain('SCRAM-SHA-256$');
    expect(all).toContain('migrate.applied');
  });

  it('REQ-SEC-003 AC1 refuses an AWS_ENDPOINT_URL override before any secret is read', () => {
    for (const name of ['AWS_ENDPOINT_URL', 'AWS_ENDPOINT_URL_SECRETS_MANAGER']) {
      const t = setup();
      expect(() =>
        createMigrateHandler({ ...t.env, [name]: 'https://elsewhere.invalid' }, t.options),
      ).toThrow(
        expect.objectContaining({ code: 'CONFIG_INVALID', message: expect.stringContaining(name) }),
      );
      expect(t.secrets.reads).toEqual([]);
    }
  });

  it('REQ-SEC-003 AC1 refuses SPUR_DATABASE_URL, local endpoints, a missing variable and plain http search', () => {
    const cases: Record<string, string | undefined>[] = [
      { ...ENV, SPUR_DATABASE_URL: 'postgres://u:p@h/spur' },
      { ...ENV, SPUR_S3_ENDPOINT: 'http://127.0.0.1:7070' },
      { ...ENV, SPUR_DATABASE_OWNER_SECRET_ARN: undefined },
      { ...ENV, SPUR_OPENSEARCH_URL: 'http://search.invalid' },
      { ...ENV, SPUR_DATABASE_CA_FILE: 'relative.pem' },
      // Q-780: required, so a missing file is named at start, not seen as a TLS error later.
      { ...ENV, SPUR_DATABASE_CA_FILE: undefined },
    ];
    for (const source of cases) {
      const t = setup();
      expect(() => createMigrateHandler(source, t.options)).toThrow(
        expect.objectContaining({ code: 'CONFIG_INVALID' }),
      );
      expect(t.secrets.reads).toEqual([]);
    }
  });

  it('REQ-DB-007 AC1 an unknown command is refused before any secret is read', async () => {
    const t = setup();
    await expect(createMigrateHandler(t.env, t.options)({ command: 'drop' })).rejects.toMatchObject(
      {
        code: 'CONFIG_INVALID',
      },
    );
    expect(t.secrets.reads).toEqual([]);
  });

  it('Q-692 AC1 an app secret for another user is refused and nothing is applied', async () => {
    const t = setup({ appUser: 'spur_owner' });
    await expect(createMigrateHandler(t.env, t.options)({})).rejects.toMatchObject({
      code: 'CONFIG_INVALID',
    });
    expect(t.database.connections).toEqual([]);
    expect(t.database.applied.size).toBe(0);
  });

  it.each<[string, Partial<RoleFlags>]>([
    ['BYPASSRLS', { rolbypassrls: true }],
    ['SUPERUSER', { rolsuper: true }],
    ['CREATEROLE', { rolcreaterole: true }],
    ['membership of spur_owner (direct or not)', { risky: ['spur_owner'] }],
    ['membership of rds_superuser', { risky: ['rds_superuser'] }],
    ['membership of a role with BYPASSRLS', { risky: ['ops_bypass'] }],
  ])(
    'REQ-SEC-001 AC1 fails when spur_app has %s, before migrating, and closes the session',
    async (_, flags) => {
      const t = setup({ roleFlags: { ...CLEAN, ...flags } });
      await expect(createMigrateHandler(t.env, t.options)({})).rejects.toMatchObject({
        code: 'INTERNAL',
      });
      expect(t.database.applied.size).toBe(0);
      expect(t.database.closed()).toBe(1);
    },
  );

  it('REQ-SEC-001 AC1 the privilege query follows role membership with pg_has_role', async () => {
    const t = setup();
    await createMigrateHandler(t.env, t.options)({});
    const query = t.database.statements.find((s) => s.includes('FROM pg_roles a')) ?? '';
    expect(query).toContain("pg_has_role(a.oid, r.oid, 'MEMBER')");
    for (const term of [
      'spur_owner',
      'rds_superuser',
      'r.rolsuper',
      'r.rolbypassrls',
      'r.rolcreaterole',
    ]) {
      expect(query).toContain(term);
    }
  });
});

const TENANT_ID = '5b0c8c55-2a3e-5f43-9d55-0b6a1c2f3e4d';
const API_KEY = `spur_${'cd'.repeat(16)}${'Z'.repeat(43)}`;

/** The migrate handler with a recording bootstrap in place of the database function. */
function tenantSetup(answer: Partial<CreateTenantResult> = {}) {
  const t = setup();
  const calls: { input: CreateTenantInput; session: MigrateConnection }[] = [];
  const options: MigrateHandlerOptions = {
    ...t.options,
    createTenant: async (session, input) => {
      calls.push({ input, session });
      return {
        tenantId: TENANT_ID,
        slug: input.slug,
        created: true,
        adminAssigned: true,
        ...answer,
      };
    },
  };
  return { ...t, calls, handler: createMigrateHandler(t.env, options) };
}

const CREATE = {
  command: 'create-tenant',
  slug: 'holdout-d-01',
  name: 'Holdout D 01',
  adminEmail: 'Runner.Person@Example.com',
} as const;

describe('migrate Lambda create-tenant command (WP-606b deliverable 2, Q-698)', () => {
  it('Q-698 AC1 runs the bootstrap on the owner session over verify-full, and returns its result', async () => {
    const t = tenantSetup();
    // The schema must be current: migrate runs first, as the deploy workflow does.
    await t.handler({ command: 'migrate' });
    const statementsBefore = t.database.statements.length;

    const result = await t.handler({ ...CREATE, apiKeyName: 'holdout' });
    expect(result).toEqual({
      command: 'create-tenant',
      tenantId: TENANT_ID,
      slug: 'holdout-d-01',
      created: true,
      adminAssigned: true,
    });
    expect(t.calls.map((c) => c.input)).toEqual([
      {
        slug: 'holdout-d-01',
        name: 'Holdout D 01',
        adminEmail: 'Runner.Person@Example.com',
        apiKeyName: 'holdout',
      },
    ]);
    const config = t.database.connections.at(-1);
    expect(config?.ssl).toBe(true);
    const url = new URL(config?.connectionString ?? '');
    expect(url.username).toBe('spur_owner');
    expect(url.searchParams.get('sslmode')).toBe('verify-full');
    // It neither sets spur_app's password nor migrates, and the session is closed.
    const mine = t.database.statements.slice(statementsBefore);
    expect(mine.some((s) => s.startsWith('ALTER ROLE'))).toBe(false);
    expect(mine.some((s) => s.includes('pg_advisory_lock'))).toBe(false);
    expect(t.database.closed()).toBe(2);
  });

  it('REQ-SEC-001 AC1 create-tenant also refuses to run when spur_app could bypass row-level security', async () => {
    const t = setup({ roleFlags: { ...CLEAN, risky: ['rds_superuser'] } });
    let called = false;
    const handler = createMigrateHandler(t.env, {
      ...t.options,
      createTenant: async () => {
        called = true;
        throw new Error('not reached');
      },
    });
    await expect(handler(CREATE)).rejects.toMatchObject({ code: 'INTERNAL' });
    expect(called).toBe(false);
    expect(t.database.closed()).toBe(1);
  });

  it('REQ-DB-007 Q-698 create-tenant refuses with CONFLICT while migrations are pending', async () => {
    const t = tenantSetup();
    await expect(t.handler(CREATE)).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(t.calls).toEqual([]);
    expect(t.database.applied.size).toBe(0);
  });

  it('REQ-SEC-005 the API key is returned once and never logged; the email is logged masked only', async () => {
    const t = tenantSetup({ apiKey: API_KEY });
    await t.handler({ command: 'migrate' });
    const result = await t.handler({ ...CREATE, apiKeyName: 'holdout' });
    expect(result).toMatchObject({ command: 'create-tenant', apiKey: API_KEY });
    const logs = t.lines.join('\n');
    expect(logs).not.toContain(API_KEY);
    expect(logs.toLowerCase()).not.toContain('runner.person');
    expect(logs).toContain('R***@Example.com');
    expect(logs).toContain(TENANT_ID);
  });

  it.each<[string, Record<string, unknown>, string]>([
    ['a bad slug', { ...CREATE, slug: 'Bad Slug' }, 'slug'],
    ['a missing slug', { ...CREATE, slug: undefined }, 'slug'],
    ['an empty name', { ...CREATE, name: '   ' }, 'name'],
    ['a name too long', { ...CREATE, name: 'n'.repeat(201) }, 'name'],
    ['a bad email', { ...CREATE, adminEmail: 'runner.person@' }, 'adminEmail'],
    ['an empty key name', { ...CREATE, apiKeyName: '' }, 'apiKeyName'],
    ['an unknown field', { ...CREATE, role: 'admin' }, 'role'],
  ])(
    'REQ-CON-003 AC4 %s is refused with CONFIG_INVALID naming the field, before any secret is read',
    async (_, event, field) => {
      const t = tenantSetup();
      let caught: unknown;
      try {
        await t.handler(event);
      } catch (error) {
        caught = error;
      }
      expect(caught).toMatchObject({ code: 'CONFIG_INVALID', details: { fields: [field] } });
      expect((caught as Error).message).toContain(field);
      // Field names only: the email is never echoed.
      expect(JSON.stringify(caught)).not.toContain('runner.person');
      expect((caught as Error).message).not.toContain('runner.person');
      expect(t.secrets.reads).toEqual([]);
      expect(t.calls).toEqual([]);
    },
  );

  it('REQ-CON-003 AC4 migrate keeps refusing extra fields', async () => {
    const t = tenantSetup();
    await expect(t.handler({ command: 'migrate', slug: 'x' })).rejects.toMatchObject({
      code: 'CONFIG_INVALID',
      details: { fields: ['slug'] },
    });
    expect(t.secrets.reads).toEqual([]);
  });
});

describe('scramSha256Verifier (Q-692)', () => {
  it('Q-692 builds a PostgreSQL SCRAM-SHA-256 verifier, the same for the same salt and new for a new salt', () => {
    const salt = Buffer.from('0123456789abcdef');
    const a = scramSha256Verifier('pencil', salt);
    expect(a).toMatch(
      /^SCRAM-SHA-256\$4096:MDEyMzQ1Njc4OWFiY2RlZg==\$[A-Za-z0-9+/]{43}=:[A-Za-z0-9+/]{43}=$/,
    );
    expect(scramSha256Verifier('pencil', salt)).toBe(a);
    expect(scramSha256Verifier('pencil')).not.toBe(scramSha256Verifier('pencil'));
    expect(scramSha256Verifier('pencil', salt)).not.toBe(scramSha256Verifier('pencil2', salt));
  });
});

const VERSION_ID = '0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b';
const MAPPING_ID = '0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a6c';
const SECRET_SOURCE = 'export default defineMapping(() => "b721-private-source")';

/** The migrate handler with a recording check in place of the database one. */
function recompileSetup(report: RecompileMappingsReport) {
  const t = setup();
  const calls: { tenantId: string; session: MigrateConnection }[] = [];
  const handler = createMigrateHandler(t.env, {
    ...t.options,
    recompileMappings: async (session, tenantId) => {
      calls.push({ tenantId, session });
      return report;
    },
  });
  return { ...t, calls, handler };
}

describe('migrate Lambda recompile-mappings command (WP-721 deliverable 1)', () => {
  const differing = {
    checked: 3,
    differing: [
      {
        tenantId: TENANT_ID,
        mappingId: MAPPING_ID,
        versionId: VERSION_ID,
        reason: 'script-differs',
      },
    ],
  } satisfies RecompileMappingsReport;

  it('WP-721 AC1 runs the check for the tenant on the owner session and returns the report', async () => {
    const t = recompileSetup(differing);
    await t.handler({ command: 'migrate' });
    const before = t.database.statements.length;
    const result = await t.handler({ command: 'recompile-mappings', tenantId: TENANT_ID });
    expect(result).toEqual({ command: 'recompile-mappings', ...differing });
    expect(t.calls.map((c) => c.tenantId)).toEqual([TENANT_ID]);
    const mine = t.database.statements.slice(before);
    expect(mine.some((s) => s.startsWith('ALTER ROLE'))).toBe(false);
    expect(mine.some((s) => s.includes('pg_advisory_lock'))).toBe(false);
    expect(new URL(t.database.connections.at(-1)?.connectionString ?? '').username).toBe(
      'spur_owner',
    );
    expect(t.database.closed()).toBe(2);
  });

  it('WP-721 AC4 logs ids, counts and reasons only', async () => {
    const t = recompileSetup(differing);
    await t.handler({ command: 'migrate' });
    await t.handler({ command: 'recompile-mappings', tenantId: TENANT_ID });
    const logs = t.lines.join('\n');
    expect(logs).toContain('migrate.recompile_mappings.done');
    expect(logs).toContain(VERSION_ID);
    expect(logs).toContain('script-differs');
    expect(logs).not.toContain('b721-private-source');
  });

  it('WP-721 REQ-DB-007 recompile-mappings refuses with CONFLICT while migrations are pending', async () => {
    const t = recompileSetup(differing);
    await expect(
      t.handler({ command: 'recompile-mappings', tenantId: TENANT_ID }),
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(t.calls).toEqual([]);
  });

  it.each<[string, Record<string, unknown>, string]>([
    ['a missing tenant id', { command: 'recompile-mappings' }, 'tenantId'],
    [
      'a tenant id that is no UUID',
      { command: 'recompile-mappings', tenantId: 'acme' },
      'tenantId',
    ],
    ['an unknown field', { command: 'recompile-mappings', tenantId: TENANT_ID, dry: false }, 'dry'],
  ])(
    'WP-721 REQ-CON-003 %s is refused with CONFIG_INVALID before any secret is read',
    async (_, event, field) => {
      const t = recompileSetup(differing);
      await expect(t.handler(event)).rejects.toMatchObject({
        code: 'CONFIG_INVALID',
        details: { fields: [field] },
      });
      expect(t.secrets.reads).toEqual([]);
      expect(t.calls).toEqual([]);
    },
  );
});

describe('recompileReason (WP-721, REQ-SCR-001)', () => {
  const stored = (fields: Partial<StoredMappingVersion> = {}): StoredMappingVersion => ({
    id: VERSION_ID,
    mappingId: MAPPING_ID,
    version: 1,
    status: 'published',
    source: SECRET_SOURCE,
    compiledJs: 'js',
    sourceMap: 'map',
    sdkVersion: SDK_VERSION,
    sourceHash: 'hash',
    ...fields,
  });
  const fresh: CompileResult = {
    ok: true,
    compiledJs: 'js',
    sourceMap: 'map',
    sdkVersion: SDK_VERSION,
    sourceHash: 'hash',
  } as CompileResult;
  const failed: CompileResult = { ok: false, diagnostics: [] };

  it.each<[string, StoredMappingVersion, CompileResult, string | null]>([
    ['a matching version', stored(), fresh, null],
    ['an altered script', stored({ compiledJs: 'js2' }), fresh, 'script-differs'],
    ['an altered source map', stored({ sourceMap: 'map2' }), fresh, 'source-map-differs'],
    ['another source hash', stored({ sourceHash: 'h2' }), fresh, 'source-hash-differs'],
    ['another SDK version', stored({ sdkVersion: '0.0.1' }), fresh, 'sdk-version-differs'],
    ['a script whose source no longer compiles', stored(), failed, 'compile-failed'],
    ['no script for a source that compiles', stored({ compiledJs: null }), fresh, 'script-missing'],
    ['a draft that did not compile and still does not', stored({ compiledJs: null }), failed, null],
  ])('WP-721 AC1 %s', (_, version, result, reason) => {
    expect(recompileReason(version, result)).toBe(reason);
  });
});
