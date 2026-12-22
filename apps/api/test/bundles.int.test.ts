import { randomBytes, randomUUID } from 'node:crypto';
import {
  createMemoryTrackingStore,
  MemoryBlobStore,
  OidcTokenVerifier,
} from '@spur/adapters-local';
import {
  createAuditRepository,
  createDbClient,
  createIdentityRepository,
  type DbClient,
  generateApiKeyFor,
  hashApiKey,
  migrateUp,
  SEED_IDS,
  seed,
  withTenant,
} from '@spur/db';
import {
  apiKey,
  channel,
  codeList,
  codeListEntry,
  envelopeProfile,
  grammar,
  mapping,
  mappingTestCase,
  mappingVersion,
  membership,
  route,
  routeInbound,
  routeOutbound,
  translationRule,
} from '@spur/db/schema';
import { sql } from 'drizzle-orm';
import { unzipSync } from 'fflate';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { dbAuditWriter } from '../src/audit.ts';
import { createAuthenticator } from '../src/auth.ts';
import { createApiServer } from '../src/server.ts';
import { IMPORT_NOT_IMPLEMENTED } from '../src/sources/bundles.ts';
import { realSources } from '../src/sources/index.ts';
import { captureLogger, gql } from './fakes.ts';

// WP-522 AC1, AC5 and AC6 (export and configBundles) against Testcontainers Postgres (WP-005
// migrations and seed, as spur_app under RLS), the memory blob store and mock-oauth2-server
// tokens.
const env = inject('env');
const T = SEED_IDS.tenants;
const U = SEED_IDS.users;
const P = SEED_IDS.partners.acme;
const clock = { now: () => new Date() };

let owner: DbClient;
let app: DbClient;
let blobs: MemoryBlobStore;
let yoga: ReturnType<typeof createApiServer>;
const globexAdminKeyId = randomUUID();
const globexAdminKey = generateApiKeyFor(globexAdminKeyId);
const SECRET_REF = `arn:aws:secretsmanager:eu-west-1:000000000000:secret:spur/${randomUUID()}`;
const RECIPIENT_REF = `${SECRET_REF}-unb-recipient`;
const GROUP_PASSWORD_REF = `${SECRET_REF}-ung-password`;
const ids = {
  channelIn: randomUUID(),
  channelOut: randomUUID(),
  route: randomUUID(),
  profile: randomUUID(),
  edifactProfile: randomUUID(),
  grammar: randomUUID(),
  mapping: randomUUID(),
  published: randomUUID(),
  draft: randomUUID(),
  rule: randomUUID(),
  list: randomUUID(),
};

/** Acme gets one of every configuration entity, a channel secret reference among them. */
async function seedAcmeConfig(db: DbClient['db']) {
  await withTenant(db, T.acme, async (tx) => {
    const t = T.acme;
    await tx.insert(channel).values([
      {
        id: ids.channelIn,
        tenantId: t,
        code: 'AS2-IN',
        name: 'AS2 in',
        direction: 'in',
        type: 'as2',
        settings: { url: 'https://acme.example/as2' },
        secretRef: SECRET_REF,
        timezone: 'UTC',
        archive: false,
        active: true,
      },
      {
        id: ids.channelOut,
        tenantId: t,
        code: 'SFTP-OUT',
        name: 'SFTP out',
        direction: 'out',
        type: 'sftp',
        settings: { host: 'sftp.example', port: 22 },
        secretRef: `${SECRET_REF}-out`,
        scheduleCron: '*/5 * * * *',
        timezone: 'Europe/Amsterdam',
        filenameTemplate: '{controlRef}.edi',
        archive: true,
        active: true,
      },
    ]);
    await tx.insert(envelopeProfile).values({
      id: ids.profile,
      tenantId: t,
      partnerId: P.retailco,
      editype: 'x12',
      settings: { isa: { senderQualifier: 'ZZ' } },
    });
    // Q-199: EDIFACT profiles hold SecretStore references for UNB and UNG passwords.
    await tx.insert(envelopeProfile).values({
      id: ids.edifactProfile,
      tenantId: t,
      partnerId: P.bigbox,
      editype: 'edifact',
      settings: {
        syntaxIdentifier: 'UNOC',
        recipientReferenceRef: RECIPIENT_REF,
        recipientReferenceQualifier: 'AA',
        groups: { sender: { id: 'ACME' }, applicationPasswordRef: GROUP_PASSWORD_REF },
      },
    });
    await tx.insert(grammar).values({
      id: ids.grammar,
      tenantId: t,
      editype: 'x12',
      messageType: '850',
      version: 1,
      status: 'published',
      body: { segments: [] },
      checksum: 'c'.repeat(64),
    });
    await tx.insert(mapping).values({
      id: ids.mapping,
      tenantId: t,
      code: 'ORDERS-TO-850',
      name: 'Orders to 850',
      fromEditype: 'json',
      fromMessageType: 'order',
      toEditype: 'x12',
      toMessageType: '850',
    });
    await tx.insert(mappingVersion).values([
      {
        id: ids.published,
        tenantId: t,
        mappingId: ids.mapping,
        version: 1,
        source: 'export default () => {}',
        compiledJs: 'module.exports = () => {}',
        sdkVersion: '1.0.0',
        sourceHash: 'a'.repeat(64),
        status: 'published',
        createdBy: U.admin,
        createdAt: new Date('2026-12-01T00:00:00Z'),
      },
      {
        id: ids.draft,
        tenantId: t,
        mappingId: ids.mapping,
        version: 2,
        source: 'draft source',
        sdkVersion: '1.0.0',
        sourceHash: 'b'.repeat(64),
        status: 'draft',
        createdBy: U.admin,
        createdAt: new Date('2026-12-02T00:00:00Z'),
      },
    ]);
    await tx.execute(
      sql`UPDATE mapping SET current_version_id = ${ids.published} WHERE id = ${ids.mapping}`,
    );
    await tx.insert(mappingTestCase).values({
      id: randomUUID(),
      tenantId: t,
      mappingId: ids.mapping,
      name: 'basic order',
      inputBlobKey: `t/${t}/tests/${ids.mapping}/x/input`,
      ctxFixture: { partner: 'RETAILCO' },
      expectedBlobKey: `t/${t}/tests/${ids.mapping}/x/expected`,
    });
    await tx.insert(translationRule).values({
      id: ids.rule,
      tenantId: t,
      fromEditype: 'json',
      fromMessageType: 'order',
      toPartnerId: P.retailco,
      mappingId: ids.mapping,
      pinnedVersionId: ids.published,
      active: true,
    });
    await tx.insert(codeList).values({
      id: ids.list,
      tenantId: t,
      code: 'UOM',
      name: 'Units',
      columns: ['x12'],
      updatedAt: new Date('2026-12-01T00:00:00Z'),
    });
    await tx.insert(codeListEntry).values([
      { tenantId: t, listId: ids.list, key: 'KG', values: { x12: 'KG' } },
      { tenantId: t, listId: ids.list, key: 'EA', values: { x12: 'EA' } },
    ]);
    await tx.insert(route).values({
      id: ids.route,
      tenantId: t,
      code: 'ORDERS',
      name: 'Orders',
      mode: 'translate',
      active: true,
      settings: {},
    });
    await tx.insert(routeInbound).values({
      id: randomUUID(),
      tenantId: t,
      routeId: ids.route,
      channelId: ids.channelIn,
      editype: 'json',
      unknownPartnerPolicy: 'error',
      seq: 1,
    });
    await tx.insert(routeOutbound).values({
      id: randomUUID(),
      tenantId: t,
      routeId: ids.route,
      channelId: ids.channelOut,
      toPartnerId: P.retailco,
      envelopeProfileId: ids.profile,
      mergePolicy: {},
      seq: 1,
    });
  });
}

beforeAll(async () => {
  const database = `spur_bundles_${randomBytes(6).toString('hex')}`;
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
  await seedAcmeConfig(owner.db);
  await withTenant(owner.db, T.globex, async (tx) => {
    await tx.insert(membership).values({ tenantId: T.globex, userId: U.admin, role: 'admin' });
    await tx.insert(apiKey).values({
      id: globexAdminKeyId,
      tenantId: T.globex,
      name: 'globex admin',
      keyHash: hashApiKey(globexAdminKey),
      scopes: ['admin'],
      createdBy: U.admin,
    });
  });
  app = createDbClient({ ...base, database, user: 'spur_app', password: env.pg.appPassword });
  blobs = new MemoryBlobStore({ clock });
  yoga = createApiServer({
    authenticator: createAuthenticator({
      verifier: new OidcTokenVerifier({ issuer: `${env.oidc}/spur-local`, audience: 'spur-api' }),
      repo: createIdentityRepository(app.db),
      clock,
    }),
    clock,
    production: false,
    blobs,
    auditWriter: dbAuditWriter(createAuditRepository(app.db)),
    sources: realSources({
      db: app.db,
      tracking: createMemoryTrackingStore({ clock }),
      blobs,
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

const tokens = new Map<string, string>();
async function tokenFor(username: string): Promise<string> {
  const cached = tokens.get(username);
  if (cached) return cached;
  const response = await fetch(`${env.oidc}/spur-local/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'password',
      username,
      password: 'any',
      client_id: 'spur-web',
      client_secret: 'any',
      scope: 'openid',
    }),
  });
  const token = ((await response.json()) as { access_token: string }).access_token;
  tokens.set(username, token);
  return token;
}

const asUser = async (role: 'admin' | 'developer' | 'operator' | 'viewer') => ({
  authorization: `Bearer ${await tokenFor(`${role}@spur.local`)}`,
  'x-spur-tenant': 'acme',
});
const globex = { 'x-api-key': globexAdminKey };
const codes = (body: { errors?: { extensions: { code: string } }[] }) =>
  body.errors?.map((e) => e.extensions.code);

const EXPORT = `mutation ($scope: ConfigScopeInput!) {
  exportConfig(scope: $scope) {
    bundle { id version manifest sourceEnv createdBy { id } createdAt }
    errors { field code message }
  }
}`;

const rows = (tenantId: string, query: ReturnType<typeof sql>) =>
  withTenant(owner.db, tenantId, async (tx) => (await tx.execute(query)).rows);

async function archive(tenantId: string, bundleId: string): Promise<Record<string, Uint8Array>> {
  const chunks: Buffer[] = [];
  for await (const chunk of await blobs.get(`t/${tenantId}/bundles/${bundleId}.zip`)) {
    chunks.push(Buffer.from(chunk as Uint8Array));
  }
  return unzipSync(new Uint8Array(Buffer.concat(chunks)));
}
const text = (bytes: Uint8Array | undefined) => Buffer.from(bytes ?? []).toString('utf8');

describe('AC1 REQ-SEC-003 REQ-DB-006 exportConfig', () => {
  let first: { id: string; version: number; manifest: Record<string, unknown> };
  let second: typeof first;

  beforeAll(async () => {
    const admin = await asUser('admin');
    const a = await gql(yoga, EXPORT, admin, { scope: { all: true } });
    const b = await gql(yoga, EXPORT, admin, { scope: { all: true } });
    expect(a.body.errors).toBeUndefined();
    expect(b.body.errors).toBeUndefined();
    first = a.body.data.exportConfig.bundle;
    second = b.body.data.exportConfig.bundle;
  });

  it('AC1 exporting the seed tenant twice gives identical archives apart from id and time', async () => {
    expect([first.version, second.version]).toEqual([1, 2]);
    const fa = await archive(T.acme, first.id);
    const fb = await archive(T.acme, second.id);
    expect(Object.keys(fa)).toEqual(Object.keys(fb));
    for (const name of Object.keys(fa).filter((n) => n !== 'manifest.json')) {
      expect(text(fb[name])).toBe(text(fa[name]));
    }
    const strip = (files: Record<string, Uint8Array>) => {
      const { bundleId: _id, exportedAt: _at, ...rest } = JSON.parse(text(files['manifest.json']));
      return rest;
    };
    expect(strip(fb)).toEqual(strip(fa));
    expect(JSON.parse(text(fa['manifest.json']))).toEqual(first.manifest);
  });

  it('REQ-SEC-003 the bundle holds no secret, secret_ref, user, key, audit or tenant id', async () => {
    const files = await archive(T.acme, first.id);
    const all = Object.values(files).map(text).join('\n');
    for (const forbidden of [
      SECRET_REF,
      'secretRef',
      'secret_ref',
      'admin@spur.local',
      U.admin,
      'keyHash',
      'globex admin',
      'createApiKey',
      T.acme,
      T.globex,
      ids.channelIn,
      ids.mapping,
    ]) {
      expect(all).not.toContain(forbidden);
    }
  });

  it('Q-076 the bundle keys every entity by code and references by code', async () => {
    const files = await archive(T.acme, first.id);
    const json = (name: string) => JSON.parse(text(files[name]));
    expect(json('partners.json').map((p: { code: string }) => p.code)).toEqual([
      'BIGBOX',
      'RETAILCO',
      'SELF',
    ]);
    expect(json('channels.json').map((c: { code: string }) => c.code)).toEqual([
      'AS2-IN',
      'SFTP-OUT',
    ]);
    const [orders] = json('routes.json');
    expect(orders).toMatchObject({
      code: 'ORDERS',
      inbound: [{ seq: 1, channel: 'AS2-IN' }],
      outbound: [
        { seq: 1, channel: 'SFTP-OUT', toPartner: 'RETAILCO', envelopeProfile: 'RETAILCO/x12' },
      ],
    });
    const [mappingEntity] = json('mappings.json');
    expect(mappingEntity).toMatchObject({
      code: 'ORDERS-TO-850',
      currentVersion: 1,
      testCases: [{ name: 'basic order', ctxFixture: { partner: 'RETAILCO' } }],
    });
    // Published versions only.
    expect(mappingEntity.versions.map((v: { version: number }) => v.version)).toEqual([1]);
    expect(json('rules.json')).toMatchObject([
      { mapping: 'ORDERS-TO-850', pinnedVersion: 1, toPartner: 'RETAILCO' },
    ]);
    expect(json('grammars.json')).toMatchObject([{ code: 'x12/850/1', status: 'published' }]);
    expect(json('code-lists.json')).toMatchObject([
      { code: 'UOM', entries: [{ key: 'EA' }, { key: 'KG' }] },
    ]);
    expect(json('partner-groups.json')).toHaveLength(1);
  });

  it('REQ-BLOB-001 REQ-API-008 the row, the object and the audit event are written once', async () => {
    const stored = await rows(
      T.acme,
      sql`SELECT id, version, blob_key FROM config_bundle ORDER BY version`,
    );
    expect(stored).toEqual([
      { id: first.id, version: 1, blob_key: `t/${T.acme}/bundles/${first.id}.zip` },
      { id: second.id, version: 2, blob_key: `t/${T.acme}/bundles/${second.id}.zip` },
    ]);
    const audit = await rows(
      T.acme,
      sql`SELECT entity_type, entity_id, actor_id FROM audit_event WHERE action = 'exportConfig' ORDER BY at`,
    );
    expect(audit).toEqual([
      { entity_type: 'config_bundle', entity_id: first.id, actor_id: U.admin },
      { entity_type: 'config_bundle', entity_id: second.id, actor_id: U.admin },
    ]);
  });

  it('WP-522 a selected scope exports only the chosen entities', async () => {
    const result = await gql(yoga, EXPORT, await asUser('admin'), {
      scope: { channelIds: [ids.channelOut], partnerIds: [P.retailco] },
    });
    const bundle = result.body.data.exportConfig.bundle;
    expect(bundle.manifest).toMatchObject({
      scope: 'selected',
      counts: { channels: 1, partners: 1, envelopeProfiles: 1, routes: 0, partnerGroups: 0 },
    });
    const files = await archive(T.acme, bundle.id);
    expect(JSON.parse(text(files['channels.json']))).toMatchObject([{ code: 'SFTP-OUT' }]);
  });

  it('WP-522 configBundles lists newest first; downloadUrl is presigned and audited', async () => {
    const result = await gql(
      yoga,
      '{ configBundles { id version downloadUrl createdBy { email } } }',
      await asUser('admin'),
    );
    expect(result.body.errors).toBeUndefined();
    const listed = result.body.data.configBundles;
    expect(listed.map((b: { version: number }) => b.version)).toEqual([3, 2, 1]);
    expect(listed[2].createdBy).toEqual({ email: 'admin@spur.local' });
    expect(listed[2].downloadUrl).toContain(`t/${T.acme}/bundles/${first.id}.zip`);
    const audit = await rows(
      T.acme,
      sql`SELECT entity_id FROM audit_event WHERE action = 'downloadConfigBundle'`,
    );
    expect(audit.map((r) => r.entity_id).sort()).toEqual(
      listed.map((b: { id: string }) => b.id).sort(),
    );
  });
});

describe('AC1 REQ-SEC-003 envelope profile secret references', () => {
  it('REQ-SEC-003 Q-199 the bundle holds no SecretStore reference from envelope settings', async () => {
    const result = await gql(yoga, EXPORT, await asUser('admin'), {
      scope: { partnerIds: [P.bigbox] },
    });
    const bundle = result.body.data.exportConfig.bundle;
    const files = await archive(T.acme, bundle.id);
    const all = Object.values(files).map(text).join('\n');
    for (const leaked of [
      RECIPIENT_REF,
      GROUP_PASSWORD_REF,
      SECRET_REF,
      'recipientReferenceRef',
      'applicationPasswordRef',
    ]) {
      expect(all).not.toContain(leaked);
    }
    // Everything else in the settings travels.
    expect(JSON.parse(text(files['envelope-profiles.json']))).toEqual([
      {
        code: 'BIGBOX/edifact',
        partner: 'BIGBOX',
        editype: 'edifact',
        settings: {
          syntaxIdentifier: 'UNOC',
          recipientReferenceQualifier: 'AA',
          groups: { sender: { id: 'ACME' } },
        },
      },
    ]);
  });
});

describe('WP-522 import is not available on the real API yet', () => {
  it('WP-522 previewConfigImport and applyConfigImport refuse and write nothing', async () => {
    const admin = await asUser('admin');
    const uploadKey = `t/${T.acme}/uploads/config_bundle/${randomUUID()}`;
    const count = () =>
      rows(
        T.acme,
        sql`SELECT (SELECT count(*)::int FROM audit_event) AS audit,
                   (SELECT count(*)::int FROM config_snapshot) AS snapshots`,
      );
    const RUNS = '{ runs(first: 200) { edges { node { id } } } }';
    const runsBefore = (await gql(yoga, RUNS, admin)).body.data.runs.edges;
    const before = await count();
    const preview = await gql(
      yoga,
      'mutation ($k: String!) { previewConfigImport(uploadKey: $k) { diffHash changes { code } } }',
      admin,
      { k: uploadKey },
    );
    expect(preview.body.data).toBeNull();
    expect(preview.body.errors).toMatchObject([
      { message: IMPORT_NOT_IMPLEMENTED, extensions: { code: 'BAD_USER_INPUT' } },
    ]);
    const apply = await gql(
      yoga,
      'mutation ($k: String!) { applyConfigImport(uploadKey: $k, expectedDiffHash: "h") { run { id } errors { code } } }',
      admin,
      { k: uploadKey },
    );
    expect(apply.body.data).toBeNull();
    expect(apply.body.errors).toMatchObject([
      { message: IMPORT_NOT_IMPLEMENTED, extensions: { code: 'BAD_USER_INPUT' } },
    ]);
    expect((await gql(yoga, RUNS, admin)).body.data.runs.edges).toEqual(runsBefore);
    expect(await count()).toEqual(before);
  });
});

describe('AC5 section 15 bundles are admin-only', () => {
  const operations = [
    '{ configBundles { id } }',
    'mutation { exportConfig(scope: { all: true }) { bundle { id } } }',
    `mutation { previewConfigImport(uploadKey: "k") { diffHash } }`,
    `mutation { applyConfigImport(uploadKey: "k", expectedDiffHash: "h") { run { id } } }`,
  ];
  it.each(['developer', 'operator', 'viewer'] as const)(
    'section 15 a %s gets FORBIDDEN for every bundle query and mutation',
    async (role) => {
      const before = await rows(T.acme, sql`SELECT count(*)::int AS n FROM config_bundle`);
      for (const op of operations) {
        expect(codes((await gql(yoga, op, await asUser(role))).body)).toEqual(['FORBIDDEN']);
      }
      expect(await rows(T.acme, sql`SELECT count(*)::int AS n FROM config_bundle`)).toEqual(before);
    },
  );
});

describe('AC6 REQ-SEC-001 bundles across tenants', () => {
  it('REQ-SEC-001 another tenant lists none of the bundles and exports only its own', async () => {
    const list = await gql(yoga, '{ configBundles { id } }', globex);
    expect(list.body.data.configBundles).toEqual([]);
    const own = await gql(yoga, EXPORT, globex, { scope: { all: true } });
    const bundle = own.body.data.exportConfig.bundle;
    expect(bundle.version).toBe(1);
    expect(bundle.manifest).toMatchObject({ sourceTenant: 'globex', counts: { channels: 0 } });
    const files = await archive(T.globex, bundle.id);
    expect(Object.values(files).map(text).join('\n')).not.toContain('AS2-IN');
  });

  it('REQ-SEC-001 exporting another tenant entity id is NOT_FOUND and writes nothing', async () => {
    const before = await rows(T.globex, sql`SELECT count(*)::int AS n FROM config_bundle`);
    const result = await gql(yoga, EXPORT, globex, {
      scope: { channelIds: [ids.channelIn], mappingIds: [ids.mapping] },
    });
    expect(result.body.data.exportConfig).toEqual({
      bundle: null,
      errors: [
        {
          field: ['scope', 'channelIds'],
          code: 'NOT_FOUND',
          message: `Not found: ${ids.channelIn}`,
        },
        { field: ['scope', 'mappingIds'], code: 'NOT_FOUND', message: `Not found: ${ids.mapping}` },
      ],
    });
    expect(await rows(T.globex, sql`SELECT count(*)::int AS n FROM config_bundle`)).toEqual(before);
  });
});
