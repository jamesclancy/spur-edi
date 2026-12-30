import { randomBytes, randomUUID } from 'node:crypto';
import {
  createMemoryTrackingStore,
  MemoryBlobStore,
  MemoryConfigSnapshots,
  MemorySearchIndex,
  OidcTokenVerifier,
  OidcUserinfoClient,
} from '@spur/adapters-local';
import {
  createAuditRepository,
  createDbClient,
  createIdentityRepository,
  createMembersRepository,
  type DbClient,
  generateApiKeyFor,
  hashApiKey,
  migrateUp,
  SEED_IDS,
  seed,
  withTenant,
} from '@spur/db';
import { apiKey, auditEvent, tenant } from '@spur/db/schema';
import { MCP_PAYLOAD_ACCESS_OFF } from '@spur/graphql';
import { eq } from 'drizzle-orm';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { dbAuditWriter } from '../src/audit.ts';
import { createAuthenticator } from '../src/auth.ts';
import { createApiServer } from '../src/server.ts';
import { realSources } from '../src/sources/index.ts';
import { databaseMfaPolicy } from '../src/sources/tenant-settings.ts';
import { captureLogger, channelDeps, gql, hashOf } from './fakes.ts';

// WP-839 (CR-094) against Testcontainers Postgres as spur_app under RLS: the setting in
// `tenant.settings`, its audit, and the guard reading it afresh at every request. Admin, Operator
// and Viewer API keys of acme act; the payload field is `PresignedUpload.url`, which needs no
// tracked artifact.
const env = inject('env');
const T = SEED_IDS.tenants;
const U = SEED_IDS.users;
const clock = { now: () => new Date() };

const MCP_UPLOAD =
  'mutation McpStageUpload { createUpload(purpose: INBOUND, filename: "orders.edi") { uploadKey url } }';
const CONSOLE_UPLOAD =
  'mutation ConsoleStageUpload { createUpload(purpose: INBOUND, filename: "orders.edi") { uploadKey url } }';
const SET = `mutation SetMcp($enabled: Boolean!) {
  setTenantMcpPayloadAccess(enabled: $enabled) { tenant { slug mcpPayloadAccess } errors { code } }
}`;
const MINE = 'query Mine { me { memberships { tenant { slug mcpPayloadAccess } } } }';

let owner: DbClient;
let app: DbClient;
let yoga: ReturnType<typeof createApiServer>;
const keyIds = { admin: randomUUID(), operator: randomUUID(), viewer: randomUUID() };
const keys = {
  admin: generateApiKeyFor(keyIds.admin),
  operator: generateApiKeyFor(keyIds.operator),
  viewer: generateApiKeyFor(keyIds.viewer),
};

beforeAll(async () => {
  const database = `spur_mcp_${randomBytes(6).toString('hex')}`;
  const base = { host: env.pg.host, port: env.pg.port };
  const admin = new pg.Client({
    ...base,
    database: 'postgres',
    user: 'postgres',
    password: env.pg.superuserPassword,
  });
  await admin.connect();
  await admin.query(`CREATE DATABASE ${database} OWNER spur_owner`);
  await admin.end();
  owner = createDbClient({ ...base, database, user: 'spur_owner', password: env.pg.ownerPassword });
  const migrator = await owner.pool.connect();
  await migrateUp(migrator);
  migrator.release();
  await seed(owner.db);
  await withTenant(owner.db, T.acme, async (tx) => {
    for (const role of ['admin', 'operator', 'viewer'] as const) {
      await tx.insert(apiKey).values({
        id: keyIds[role],
        tenantId: T.acme,
        name: `acme ${role}`,
        keyHash: hashApiKey(keys[role]),
        scopes: [role],
        createdBy: U[role],
      });
    }
  });
  app = createDbClient({ ...base, database, user: 'spur_app', password: env.pg.appPassword });
  const persistedDocuments = new Map(
    [MCP_UPLOAD, CONSOLE_UPLOAD, SET, MINE].map((text) => [hashOf(text), text] as const),
  );
  yoga = createApiServer({
    authenticator: createAuthenticator({
      verifier: new OidcTokenVerifier({ issuer: `${env.oidc}/spur-local`, audience: 'spur-api' }),
      repo: createIdentityRepository(app.db),
      clock,
      userinfo: new OidcUserinfoClient({ issuer: `${env.oidc}/spur-local` }),
      profiles: createMembersRepository(app.db),
      mfaPolicy: databaseMfaPolicy(app.db),
    }),
    clock,
    production: true,
    persistedDocuments,
    mcpDocuments: new Set([hashOf(MCP_UPLOAD)]),
    blobs: new MemoryBlobStore({ clock, presignBaseUrl: 'http://blobs.test/presigned' }),
    auditWriter: dbAuditWriter(createAuditRepository(app.db)),
    sources: realSources({
      ...channelDeps(),
      db: app.db,
      tracking: createMemoryTrackingStore({ clock }),
      blobs: new MemoryBlobStore({ clock }),
      search: new MemorySearchIndex(),
      snapshots: new MemoryConfigSnapshots(),
      clock,
    }),
    logger: captureLogger(),
    ready: async () => true,
  });
});
afterAll(async () => {
  await app?.close();
  await owner?.close();
});

const as = (role: keyof typeof keys) => ({ 'x-api-key': keys[role] });
const byHash = (text: string) => ({ documentId: `sha256:${hashOf(text)}` });
const reasons = (body: { errors?: { extensions?: Record<string, unknown> }[] }) =>
  body.errors?.map((e) => e.extensions?.reason ?? e.extensions?.code);

const settingsOf = async (id: string) =>
  withTenant(owner.db, id, async (tx) => {
    const [row] = await tx
      .select({ settings: tenant.settings })
      .from(tenant)
      .where(eq(tenant.id, id));
    return row?.settings;
  });
const auditOf = async (action: string) =>
  withTenant(owner.db, T.acme, (tx) =>
    tx
      .select({
        actorId: auditEvent.actorId,
        entityType: auditEvent.entityType,
        entityId: auditEvent.entityId,
        before: auditEvent.before,
        after: auditEvent.after,
      })
      .from(auditEvent)
      .where(eq(auditEvent.action, action))
      .orderBy(auditEvent.at),
  );

describe('WP-839 CR-094 MCP payload access over Postgres', () => {
  it('WP-839 AC1 CR-094 tenants without the setting read false', async () => {
    const { body } = await gql(yoga, byHash(MINE), as('admin'));
    expect(body.errors).toBeUndefined();
    expect(body.data.me.memberships).toEqual([
      { tenant: { slug: 'acme', mcpPayloadAccess: false } },
    ]);
    expect(await settingsOf(T.acme)).toEqual({});
  });

  it('WP-839 AC2 REQ-MCP-010 with the setting off, the MCP document is refused and the console document is served', async () => {
    const mcp = await gql(yoga, byHash(MCP_UPLOAD), as('operator'));
    expect(reasons(mcp.body)).toEqual([MCP_PAYLOAD_ACCESS_OFF]);
    const console = await gql(yoga, byHash(CONSOLE_UPLOAD), as('operator'));
    expect(console.body.errors).toBeUndefined();
    expect(console.body.data.createUpload.url).toMatch(/^http:\/\/blobs\.test\//);
    expect(await auditOf('mcp.payload_read')).toEqual([]);
  });

  it('WP-839 AC1 section 15 an Operator cannot turn it on', async () => {
    const { body } = await gql(yoga, byHash(SET), as('operator'), { enabled: true });
    expect(body.errors?.[0]?.extensions?.code).toBe('FORBIDDEN');
    expect(await settingsOf(T.acme)).toEqual({});
    expect(await auditOf('setTenantMcpPayloadAccess')).toEqual([]);
  });

  it('WP-839 AC1 REQ-SEC-008 an Admin turns it on in the tenant row, audited with before and after', async () => {
    const { body } = await gql(yoga, byHash(SET), as('admin'), { enabled: true });
    expect(body.data.setTenantMcpPayloadAccess).toEqual({
      tenant: { slug: 'acme', mcpPayloadAccess: true },
      errors: [],
    });
    expect(await settingsOf(T.acme)).toEqual({ mcpPayloadAccess: true });
    expect(await settingsOf(T.globex)).toEqual({});
    expect(await auditOf('setTenantMcpPayloadAccess')).toEqual([
      {
        actorId: U.admin,
        entityType: 'tenant',
        entityId: T.acme,
        before: { mcpPayloadAccess: false },
        after: { mcpPayloadAccess: true },
      },
    ]);
  });

  it('WP-839 AC3 REQ-MCP-010 with it on, the Operator gets the field and one mcp.payload_read row; a Viewer is refused', async () => {
    const call = randomUUID();
    const headers = { ...as('operator'), 'spur-mcp-tool': 'stage_upload', 'spur-mcp-call': call };
    const { body } = await gql(yoga, byHash(MCP_UPLOAD), headers);
    expect(body.errors).toBeUndefined();
    const url = body.data.createUpload.url as string;
    expect(url).toMatch(/^http:\/\/blobs\.test\//);
    const rows = await auditOf('mcp.payload_read');
    expect(rows).toEqual([
      {
        actorId: U.operator,
        entityType: 'presigned_upload',
        entityId: call,
        before: null,
        after: { field: 'PresignedUpload.url', callId: call },
      },
    ]);
    // AC7: the row holds no content, not even the presigned URL.
    expect(JSON.stringify(rows)).not.toContain(url);
    const viewer = await gql(yoga, byHash(MCP_UPLOAD), as('viewer'));
    expect(viewer.body.errors?.[0]?.extensions?.code).toBe('FORBIDDEN');
    expect(await auditOf('mcp.payload_read')).toHaveLength(1);
  });

  it('WP-839 AC4 REQ-MCP-010 turning it off removes the setting and the very next MCP request is refused', async () => {
    const before = await gql(yoga, byHash(MCP_UPLOAD), as('operator'));
    expect(before.body.errors).toBeUndefined();
    const off = await gql(yoga, byHash(SET), as('admin'), { enabled: false });
    expect(off.body.data.setTenantMcpPayloadAccess.tenant).toEqual({
      slug: 'acme',
      mcpPayloadAccess: false,
    });
    expect(await settingsOf(T.acme)).toEqual({});
    const next = await gql(yoga, byHash(MCP_UPLOAD), as('operator'));
    expect(reasons(next.body)).toEqual([MCP_PAYLOAD_ACCESS_OFF]);
    expect((await auditOf('setTenantMcpPayloadAccess')).map((r) => r.after)).toEqual([
      { mcpPayloadAccess: true },
      { mcpPayloadAccess: false },
    ]);
  });
});
