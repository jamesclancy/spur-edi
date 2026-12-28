import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import {
  createAdapters,
  createMemoryTrackingStore,
  MemoryBlobStore,
  MemoryConfigSnapshots,
  MemorySearchIndex,
  OidcTokenVerifier,
  OidcUserinfoClient,
} from '@spur/adapters-local';
import { compileTenantConfig } from '@spur/config-compiler';
import {
  createAuditRepository,
  createBundlesRepository,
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
  partner,
  route,
  routeInbound,
  routeOutbound,
  tenant,
  translationRule,
} from '@spur/db/schema';
import { buildBundleArchive, readBundleArchive } from '@spur/domain';
import { createEngineHandlers } from '@spur/engine';
import { type GrammarDocument, parseGrammar, type RecordDef } from '@spur/grammar';
import { configDiff, diffHashOf } from '@spur/graphql';
import type { CompiledEnvelopeProfile, CompiledGrammar } from '@spur/ports';
import { compileMapping } from '@spur/script-runtime';
import { eq, sql } from 'drizzle-orm';
import { unzipSync } from 'fflate';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { dbAuditWriter } from '../src/audit.ts';
import { createAuthenticator } from '../src/auth.ts';
import { apiChannelRegistry } from '../src/channel-registry.ts';
import { createApiServer } from '../src/server.ts';
import { inlineImportRunner } from '../src/sources/bundle-import-runner.ts';
import { realSources } from '../src/sources/index.ts';
import { MAPPING_ENTRY_PATH } from '../src/sources/mappings.ts';
import { databaseMfaPolicy } from '../src/sources/tenant-settings.ts';
import { captureLogger, channelDeps, gql, offlineChannelClients } from './fakes.ts';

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
const tracking = createMemoryTrackingStore({ clock });
/** An empty tenant to import into (AC2). */
const TARGET = randomUUID();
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

const PUBLISHED_SOURCE = 'export default () => {}';

/** Channel settings that pass the registered schemas, as bundle import checks them (Q-587). */
const AS2_IN_SETTINGS = {
  agreementId: 'a-0123456789abcdef0',
  serverId: 's-0123456789abcdef0',
  localProfileId: 'p-0123456789abcdef0',
  partnerProfileId: 'p-0123456789abcdef1',
};
const AS2_IN_SETTINGS_V2 = { ...AS2_IN_SETTINGS, partnerProfileId: 'p-0123456789abcdef2' };
const sftpSettings = (host: string, direction: 'in' | 'out') => ({
  host,
  port: 22,
  username: 'spur',
  hostKeys: [`SHA256:${'A'.repeat(43)}`],
  ...(direction === 'in' ? { inboundPath: '/in' } : { outboundPath: '/out' }),
});

/** Acme gets one of every configuration entity, a channel secret reference among them. */
async function seedAcmeConfig(db: DbClient['db']) {
  const published = await compileMapping({
    entry: { path: MAPPING_ENTRY_PATH, source: PUBLISHED_SOURCE },
  });
  if (!published.ok) throw new Error('the fixture mapping does not compile');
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
        settings: AS2_IN_SETTINGS,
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
        settings: sftpSettings('sftp.example', 'out'),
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
      settings: { editype: 'x12', senderQualifier: 'ZZ' },
    });
    // Q-199: EDIFACT profiles hold SecretStore references for UNB and UNG passwords.
    await tx.insert(envelopeProfile).values({
      id: ids.edifactProfile,
      tenantId: t,
      partnerId: P.bigbox,
      editype: 'edifact',
      settings: {
        editype: 'edifact',
        syntaxIdentifier: 'UNOC',
        recipientReferenceRef: RECIPIENT_REF,
        recipientReferenceQualifier: 'AA',
        groups: {
          sender: { id: 'ACME' },
          recipient: { id: 'BIGBOX' },
          applicationPasswordRef: GROUP_PASSWORD_REF,
        },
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
        source: PUBLISHED_SOURCE,
        // WP-538: import stores the compiler's output, so the fixture holds it too.
        compiledJs: published.compiledJs,
        sourceMap: published.sourceMap,
        sdkVersion: published.sdkVersion,
        sourceHash: published.sourceHash,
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
      mergePolicy: { kind: 'none' },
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
  await withTenant(owner.db, TARGET, async (tx) => {
    await tx
      .insert(tenant)
      .values({ id: TARGET, slug: 'target', name: 'Target', settings: {}, createdAt: new Date() });
    await tx.insert(membership).values({ tenantId: TARGET, userId: U.admin, role: 'admin' });
  });
  app = createDbClient({ ...base, database, user: 'spur_app', password: env.pg.appPassword });
  blobs = new MemoryBlobStore({ clock });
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
    production: false,
    blobs,
    auditWriter: dbAuditWriter(createAuditRepository(app.db)),
    sources: realSources({
      ...channelDeps(),
      db: app.db,
      tracking,
      blobs,
      search: new MemorySearchIndex(),
      snapshots: new MemoryConfigSnapshots(),
      clock,
      // WP-720: waits for the import, so a test reads the ended run in the answer.
      importRunner: (execute) => inlineImportRunner(execute, { wait: true }),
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
          editype: 'edifact',
          syntaxIdentifier: 'UNOC',
          recipientReferenceQualifier: 'AA',
          groups: { sender: { id: 'ACME' }, recipient: { id: 'BIGBOX' } },
        },
      },
    ]);
  });
});

const asTarget = async () => ({ ...(await asUser('admin')), 'x-spur-tenant': 'target' });
const PREVIEW = `mutation ($k: String!) {
  previewConfigImport(uploadKey: $k) { diffHash changes { entityType code action before after } }
}`;
const APPLY = `mutation ($k: String!, $h: String!) {
  applyConfigImport(uploadKey: $k, expectedDiffHash: $h) {
    run { id trigger status counts { ok error } endedAt }
    errors { field code message }
  }
}`;

async function rawBundle(tenantId: string, bundleId: string): Promise<Uint8Array> {
  const chunks: Buffer[] = [];
  for await (const chunk of await blobs.get(`t/${tenantId}/bundles/${bundleId}.zip`)) {
    chunks.push(Buffer.from(chunk as Uint8Array));
  }
  return new Uint8Array(Buffer.concat(chunks));
}

/** Exports Acme in full and stages the archive as an upload of `tenantId` (Q-073). */
async function stageAcmeExport(tenantId: string): Promise<string> {
  const exported = await gql(yoga, EXPORT, await asUser('admin'), { scope: { all: true } });
  const bytes = await rawBundle(T.acme, exported.body.data.exportConfig.bundle.id);
  return stage(tenantId, bytes);
}
async function stage(tenantId: string, bytes: Uint8Array): Promise<string> {
  const uploadId = randomUUID();
  const key = `t/${tenantId}/uploads/config_bundle/${uploadId}`;
  await blobs.put(key, bytes, { tenantId, artifactId: uploadId, contentType: 'application/zip' });
  return key;
}

/** The tenant's whole configuration as bundle records, read under RLS. */
async function configOf(tenantId: string) {
  const read = await withTenant(app.db, tenantId, (tx) =>
    createBundlesRepository().readConfig(tx, tenantId, {
      all: true,
      partnerIds: [],
      channelIds: [],
      routeIds: [],
      ruleIds: [],
      grammarIds: [],
      mappingIds: [],
      codeListIds: [],
    }),
  );
  if (!read.ok) throw new Error('expected ok');
  // Test cases travel as metadata only and are never imported (SPEC-Q-217).
  return {
    ...read.entities,
    mappings: read.entities.mappings.map(({ testCases: _t, ...m }) => m),
  };
}
type ApplyPayload = {
  run: { id: string; status: string } | null;
  errors: { field: string[]; code: string; message: string }[];
};
/**
 * WP-720 (Q-750): a bundle fault the request finds (archive, parse, channel settings, hash) is a
 * CONFIG_INVALID UserError on `uploadKey`; one only the import finds (its writes) ends the run
 * ERROR with the reason audited on the run (Q-898). Returns how many audit rows it added.
 */
async function expectApplyRefused(
  tenantId: string,
  payload: ApplyPayload,
  message: string,
): Promise<number> {
  if (payload.run === null) {
    expect(payload.errors).toEqual([
      { field: ['uploadKey'], code: 'CONFIG_INVALID', message: expect.stringContaining(message) },
    ]);
    return 0;
  }
  expect(payload).toMatchObject({ run: { status: 'ERROR' }, errors: [] });
  const audits = await rows(
    tenantId,
    sql`SELECT after FROM audit_event WHERE action = 'applyConfigImport' AND entity_id = ${payload.run.id}`,
  );
  expect(audits).toEqual([
    {
      after: expect.objectContaining({ status: 'error', reason: expect.stringContaining(message) }),
    },
  ]);
  return 1;
}

const counts = (tenantId: string) =>
  rows(
    tenantId,
    sql`SELECT (SELECT count(*)::int FROM audit_event WHERE action = 'applyConfigImport') AS audit,
               (SELECT coalesce(max(version), 0)::int FROM config_snapshot) AS snapshot,
               (SELECT count(*)::int FROM config_snapshot) AS snapshots`,
  ).then(([row]) => row as { audit: number; snapshot: number; snapshots: number });

describe('AC2 AC4 config import round trip into an empty tenant', () => {
  let key: string;
  let preview: { diffHash: string; changes: { entityType: string; action: string }[] };

  beforeAll(async () => {
    key = await stageAcmeExport(TARGET);
    const result = await gql(yoga, PREVIEW, await asTarget(), { k: key });
    expect(result.body.errors).toBeUndefined();
    preview = result.body.data.previewConfigImport;
  }, 20_000);

  it('AC2 the preview of an export into an empty tenant creates every entity and writes nothing', async () => {
    expect(preview.diffHash).toMatch(/^[0-9a-f]{64}$/);
    expect(new Set(preview.changes.map((c) => c.action))).toEqual(new Set(['CREATE']));
    const source = await configOf(T.acme);
    expect(preview.changes).toHaveLength(Object.values(source).flat().length);
    expect(Object.values(await configOf(TARGET)).flat()).toEqual([]);
    expect(await counts(TARGET)).toEqual({ audit: 0, snapshot: 0, snapshots: 0 });
  });

  it('AC2 AC4 apply returns a completed run, audits, publishes once and matches the source', async () => {
    const result = await gql(yoga, APPLY, await asTarget(), { k: key, h: preview.diffHash });
    expect(result.body.errors).toBeUndefined();
    const { run, errors } = result.body.data.applyConfigImport;
    expect(errors).toEqual([]);
    // REQ-API-009, Q-076 point 3: the run is MANUAL and already complete.
    expect(run).toMatchObject({
      trigger: 'MANUAL',
      status: 'OK',
      counts: { ok: preview.changes.length, error: 0 },
    });
    expect(run.endedAt).not.toBeNull();
    expect(await tracking.getRun(TARGET, run.id)).toMatchObject({ status: 'ok' });
    // REQ-API-008: one event per applied change and one for the import; one snapshot version.
    expect(await counts(TARGET)).toEqual({
      audit: preview.changes.length + 1,
      snapshot: 1,
      snapshots: 1,
    });
    expect(await configOf(TARGET)).toEqual(await configOf(T.acme));
    // REQ-SEC-003: imported channels have no secret in the target.
    expect(
      await rows(TARGET, sql`SELECT count(*)::int AS n FROM channel WHERE secret_ref IS NOT NULL`),
    ).toEqual([{ n: 0 }]);
  });

  it('AC2 a second preview of the same bundle shows no changes', async () => {
    const again = await gql(yoga, PREVIEW, await asTarget(), { k: key });
    expect(again.body.data.previewConfigImport.changes).toEqual([]);
  });
});

describe('AC3 AC4 Q-076 updates keep target secrets and refuse a stale preview', () => {
  const CHANNEL_SECRET = `${SECRET_REF}-target`;
  const TARGET_RECIPIENT = `${RECIPIENT_REF}-target`;
  let key: string;
  let diffHash: string;

  beforeAll(async () => {
    // The target sets its own secrets, and gains a channel the source does not have.
    await withTenant(owner.db, TARGET, async (tx) => {
      await tx.execute(
        sql`UPDATE channel SET secret_ref = ${CHANNEL_SECRET} WHERE code = 'AS2-IN'`,
      );
      await tx.execute(
        sql`UPDATE envelope_profile SET settings = settings || ${JSON.stringify({ recipientReferenceRef: TARGET_RECIPIENT })}::jsonb WHERE editype = 'edifact'`,
      );
      await tx.insert(channel).values({
        id: randomUUID(),
        tenantId: TARGET,
        code: 'TARGET-ONLY',
        name: 'Target only',
        direction: 'in',
        type: 'as2',
        settings: { url: 'https://target.example/as2' },
        timezone: 'UTC',
        archive: false,
        active: true,
      });
    });
    // The source changes a channel and the EDIFACT profile.
    await withTenant(owner.db, T.acme, async (tx) => {
      await tx.execute(
        sql`UPDATE channel SET settings = ${JSON.stringify(AS2_IN_SETTINGS_V2)}::jsonb WHERE id = ${ids.channelIn}`,
      );
      await tx.execute(
        sql`UPDATE envelope_profile SET settings = settings || '{"syntaxIdentifier":"UNOB"}'::jsonb WHERE id = ${ids.edifactProfile}`,
      );
    });
    key = await stageAcmeExport(TARGET);
    const result = await gql(yoga, PREVIEW, await asTarget(), { k: key });
    expect(result.body.errors).toBeUndefined();
    diffHash = result.body.data.previewConfigImport.diffHash;
    expect(
      result.body.data.previewConfigImport.changes.map(
        (c: { entityType: string; code: string; action: string }) =>
          `${c.action} ${c.entityType} ${c.code}`,
      ),
    ).toEqual([
      'UPDATE envelopeProfile BIGBOX/edifact',
      'UPDATE channel AS2-IN',
      'DELETE channel TARGET-ONLY',
    ]);
    // The diff shows no secret reference on either side.
    expect(JSON.stringify(result.body.data)).not.toContain(TARGET_RECIPIENT);
  }, 20_000);

  it('AC3 apply with a stale diff hash is a UserError and applies nothing', async () => {
    await withTenant(owner.db, TARGET, (tx) =>
      tx.execute(sql`UPDATE partner SET name = 'Changed after preview' WHERE code = 'BIGBOX'`),
    );
    const before = await counts(TARGET);
    const result = await gql(yoga, APPLY, await asTarget(), { k: key, h: diffHash });
    expect(result.body.data.applyConfigImport).toEqual({
      run: null,
      errors: [
        {
          field: ['expectedDiffHash'],
          code: 'CONFLICT',
          message: 'The configuration changed since the preview; preview again',
        },
      ],
    });
    expect(await counts(TARGET)).toEqual(before);
    expect(
      await rows(
        TARGET,
        sql`SELECT settings->>'syntaxIdentifier' AS s FROM envelope_profile WHERE editype = 'edifact'`,
      ),
    ).toEqual([{ s: 'UNOC' }]);
  });

  it('Q-076 Q-074 a fresh apply updates, deactivates and keeps the target secrets', async () => {
    const fresh = await gql(yoga, PREVIEW, await asTarget(), { k: key });
    const before = await counts(TARGET);
    const result = await gql(yoga, APPLY, await asTarget(), {
      k: key,
      h: fresh.body.data.previewConfigImport.diffHash,
    });
    expect(result.body.data.applyConfigImport.errors).toEqual([]);
    expect(await counts(TARGET)).toEqual({
      audit: before.audit + fresh.body.data.previewConfigImport.changes.length + 1,
      snapshot: before.snapshot + 1,
      snapshots: before.snapshots + 1,
    });
    const [ch] = await rows(
      TARGET,
      sql`SELECT secret_ref, settings FROM channel WHERE code = 'AS2-IN'`,
    );
    expect(ch).toEqual({
      secret_ref: CHANNEL_SECRET,
      settings: AS2_IN_SETTINGS_V2,
    });
    const [profile] = await rows(
      TARGET,
      sql`SELECT settings FROM envelope_profile WHERE editype = 'edifact'`,
    );
    expect(profile?.settings).toMatchObject({
      syntaxIdentifier: 'UNOB',
      recipientReferenceRef: TARGET_RECIPIENT,
    });
    // Absent from the bundle: the reference the target never had stays absent.
    expect(profile?.settings).not.toHaveProperty('groups.applicationPasswordRef');
    expect(await rows(TARGET, sql`SELECT active FROM channel WHERE code = 'TARGET-ONLY'`)).toEqual([
      { active: false },
    ]);
    const again = await gql(yoga, PREVIEW, await asTarget(), { k: key });
    expect(again.body.data.previewConfigImport.changes).toEqual([]);
  });
});

describe('AC6 REQ-SEC-001 import upload keys', () => {
  it('REQ-SEC-001 an upload key under another tenant prefix is rejected and nothing is written', async () => {
    const key = await stageAcmeExport(T.acme);
    const before = await counts(T.globex);
    const preview = await gql(yoga, PREVIEW, globex, { k: key });
    expect(preview.body.errors).toMatchObject([
      {
        message: 'Not an upload key of this tenant and purpose',
        extensions: { code: 'BAD_USER_INPUT' },
      },
    ]);
    const apply = await gql(yoga, APPLY, globex, { k: key, h: 'h' });
    expect(apply.body.data.applyConfigImport).toEqual({
      run: null,
      errors: [
        {
          field: ['uploadKey'],
          code: 'FIELD_INVALID',
          message: 'Not an upload key of this tenant and purpose',
        },
      ],
    });
    expect(await counts(T.globex)).toEqual(before);
    expect(await rows(T.globex, sql`SELECT count(*)::int AS n FROM channel`)).toEqual([{ n: 0 }]);
  });

  it('Q-076 a missing or damaged upload is a clear error and changes nothing', async () => {
    const admin = await asUser('admin');
    const missing = `t/${T.acme}/uploads/config_bundle/${randomUUID()}`;
    const none = await gql(yoga, PREVIEW, admin, { k: missing });
    expect(none.body.errors).toMatchObject([
      { message: 'Nothing was uploaded at this key', extensions: { code: 'BAD_USER_INPUT' } },
    ]);
    const damaged = await stage(T.acme, new Uint8Array(Buffer.from('not a zip')));
    const before = await counts(T.acme);
    const apply = await gql(yoga, APPLY, admin, { k: damaged, h: 'h' });
    expect(apply.body.data.applyConfigImport).toEqual({
      run: null,
      errors: [
        {
          field: ['uploadKey'],
          code: 'CONFIG_INVALID',
          message: 'The upload is not a zip archive',
        },
      ],
    });
    expect(await counts(T.acme)).toEqual(before);
  });
});

describe('Q-076 a selected bundle resolves references in the target', () => {
  it('Q-076 the preview refuses a reference that is neither in the bundle nor in the target', async () => {
    const exported = await gql(yoga, EXPORT, await asUser('admin'), {
      scope: { routeIds: [ids.route] },
    });
    const bytes = await rawBundle(T.acme, exported.body.data.exportConfig.bundle.id);
    const key = await stage(T.globex, bytes);
    const before = await counts(T.globex);
    const preview = await gql(yoga, PREVIEW, globex, { k: key });
    expect(preview.body.errors).toMatchObject([
      {
        message:
          'routes ORDERS names channel AS2-IN, which is neither in the bundle nor in this tenant',
        extensions: { code: 'BAD_USER_INPUT' },
      },
    ]);
    expect(await counts(T.globex)).toEqual(before);
    expect(await rows(T.globex, sql`SELECT count(*)::int AS n FROM route`)).toEqual([{ n: 0 }]);
  });
});

describe('Q-217 point 5 bad bundle content is a user error, never INTERNAL', () => {
  const meta = (scope: 'all' | 'selected') => ({
    bundleId: randomUUID(),
    sourceTenant: 'target',
    sourceEnv: 'test',
    exportedAt: new Date().toISOString(),
    scope,
  });
  const expectRefused = async (key: string, message: string, hash = 'h') => {
    const before = await counts(TARGET);
    const config = await configOf(TARGET);
    const preview = await gql(yoga, PREVIEW, await asTarget(), { k: key });
    expect(preview.body.errors).toMatchObject([
      { message: expect.stringContaining(message), extensions: { code: 'BAD_USER_INPUT' } },
    ]);
    const apply = await gql(yoga, APPLY, await asTarget(), { k: key, h: hash });
    const added = await expectApplyRefused(TARGET, apply.body.data.applyConfigImport, message);
    expect(await counts(TARGET)).toEqual({ ...before, audit: before.audit + added });
    expect(await configOf(TARGET)).toEqual(config);
  };

  it('REQ-DB-004 a value outside a database CHECK is refused at preview and apply', async () => {
    const entities = await configOf(TARGET);
    entities.channels = entities.channels.map((c) => ({ ...c, direction: 'sideways' }));
    const key = await stage(TARGET, buildBundleArchive(entities, meta('selected')).bytes);
    await expectRefused(key, 'Invalid channels entry in the bundle at 0.direction');
  });

  it('REQ-DB-004 an all import after the source renamed a partner keeps identifiers unique', async () => {
    const entities = await configOf(TARGET);
    const renamed = entities.partners.find((p) => p.code === 'RETAILCO');
    expect(renamed?.identifiers).not.toEqual([]);
    entities.partners = entities.partners.map((p) =>
      p.code === 'RETAILCO' ? { ...p, code: 'RETAILCO-NEW' } : p,
    );
    const key = await stage(TARGET, buildBundleArchive(entities, meta('all')).bytes);
    // The hash a preview would have given, so apply reaches its writes.
    const hash = diffHashOf(configDiff(entities, await configOf(TARGET), 'all'));
    await expectRefused(key, 'partners RETAILCO-NEW: identifier', hash);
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

describe('WP-317 AC5 CR-032 bundles keep the acknowledgement settings', () => {
  const meta = () => ({
    bundleId: randomUUID(),
    sourceTenant: 'target',
    sourceEnv: 'test',
    exportedAt: new Date().toISOString(),
    scope: 'all' as const,
  });
  const setPartner = (code: string, ackSlaMinutes: number | null, attributes: object) =>
    withTenant(owner.db, TARGET, (tx) =>
      tx.update(partner).set({ ackSlaMinutes, attributes }).where(eq(partner.code, code)),
    );
  const partnerOf = async (code: string) =>
    (await configOf(TARGET)).partners.find((p) => p.code === code);

  it('REQ-ACK-004 an empty deadline and the setting survive export and import', async () => {
    await setPartner('BIGBOX', null, { acknowledgesOurFiles: true });
    const exported = await gql(yoga, EXPORT, await asTarget(), { scope: { all: true } });
    expect(exported.body.errors).toBeUndefined();
    const bytes = await rawBundle(TARGET, exported.body.data.exportConfig.bundle.id);
    const files = unzipSync(bytes);
    const partners = Object.entries(files).find(([name]) => /(^|\/)partners\.json$/.test(name));
    expect(text(partners?.[1])).toMatch(/"ackSlaMinutes": ?null/);
    const preview = await gql(yoga, PREVIEW, await asTarget(), { k: await stage(TARGET, bytes) });
    expect(preview.body.errors).toBeUndefined();
    expect(preview.body.data.previewConfigImport.changes).toEqual([]);
    expect(await partnerOf('BIGBOX')).toMatchObject({
      ackSlaMinutes: null,
      attributes: { acknowledgesOurFiles: true },
    });
  });

  it('REQ-ACK-004 a bundle from before the change imports; the preview shows the setting turned off and 0 read as empty', async () => {
    await setPartner('BIGBOX', null, { acknowledgesOurFiles: true });
    await setPartner('RETAILCO', 60, {});
    const old = await configOf(TARGET);
    old.partners = old.partners.map((p) => {
      if (p.code === 'BIGBOX') return { ...p, ackSlaMinutes: 1440, attributes: {} };
      if (p.code === 'RETAILCO') return { ...p, ackSlaMinutes: 0 };
      return p;
    });
    const key = await stage(TARGET, buildBundleArchive(old, meta()).bytes);
    const preview = await gql(yoga, PREVIEW, await asTarget(), { k: key });
    expect(preview.body.errors).toBeUndefined();
    const { changes, diffHash } = preview.body.data.previewConfigImport;
    const byCode = Object.fromEntries(
      (changes as { code: string; before: object; after: object }[]).map((c) => [c.code, c]),
    );
    expect(Object.keys(byCode).sort()).toEqual(['BIGBOX', 'RETAILCO']);
    expect(byCode.BIGBOX).toMatchObject({
      action: 'UPDATE',
      before: { ackSlaMinutes: null, attributes: { acknowledgesOurFiles: true } },
      after: { ackSlaMinutes: 1440, attributes: {} },
    });
    expect(byCode.RETAILCO).toMatchObject({
      before: { ackSlaMinutes: 60 },
      after: { ackSlaMinutes: null },
    });

    const applied = await gql(yoga, APPLY, await asTarget(), { k: key, h: diffHash });
    expect(applied.body.data.applyConfigImport.errors).toEqual([]);
    expect(await partnerOf('BIGBOX')).toMatchObject({ ackSlaMinutes: 1440, attributes: {} });
    expect(await partnerOf('RETAILCO')).toMatchObject({ ackSlaMinutes: null });
  });
});

// AC7: what the engine needs beside B's imported rows to read an X12 file and answer it with a
// 997. The demo transaction set is the grammar pack sample cut at ST, as the engine tests cut it;
// the 997 has the shape of one under invented segment ids (Q-007), since the engine goes by the
// structure.
const DEMO_ORDER = parseGrammar(
  readFileSync(
    new URL(
      '../../../packages/grammar-packs/samples/x12/ZZ_DEMO_ORDER.sample.yaml',
      import.meta.url,
    ),
    'utf8',
  ),
  'yaml',
);
const DEMO_SET: GrammarDocument = {
  ...DEMO_ORDER,
  messageType: 'ZZ_DEMO_SET',
  structure: [
    { record: 'ST', min: 1, max: 1 },
    { record: 'ZHD', min: 1, max: 1 },
    { group: 'ZLN_LOOP', min: 1, max: 9999, children: [{ record: 'ZLN', min: 1, max: 1 }] },
    { record: 'ZTT', min: 1, max: 1 },
    { record: 'SE', min: 1, max: 1 },
  ],
};
const anFields = (tag: string, count: number): RecordDef => ({
  fields: Array.from({ length: count }, (_, i) => ({ id: `${tag}0${i + 1}`, type: 'AN' as const })),
});
const DEMO_997: GrammarDocument = {
  ...DEMO_SET,
  messageType: 'DEMO_997',
  syntax: { ...DEMO_SET.syntax, transactionSetId: '997' },
  structure: [
    { record: 'ST', min: 1, max: 1 },
    { record: 'ZGR', min: 1, max: 1 },
    {
      group: 'SETS',
      min: 0,
      max: 999999,
      children: [
        { record: 'ZSR', min: 1, max: 1 },
        {
          group: 'NOTES',
          min: 0,
          max: 999999,
          children: [
            { record: 'ZSN', min: 1, max: 1 },
            { record: 'ZEN', min: 0, max: 99 },
          ],
        },
        { record: 'ZSS', min: 1, max: 1 },
      ],
    },
    { record: 'ZGS', min: 1, max: 1 },
    { record: 'SE', min: 1, max: 1 },
  ],
  records: {
    ST: DEMO_SET.records?.ST as RecordDef,
    SE: DEMO_SET.records?.SE as RecordDef,
    ZGR: anFields('ZGR', 2),
    ZSR: anFields('ZSR', 2),
    ZSN: anFields('ZSN', 4),
    ZEN: anFields('ZEN', 4),
    ZSS: anFields('ZSS', 6),
    ZGS: anFields('ZGS', 9),
  },
};
const grammarRow = (doc: GrammarDocument, tenantId?: string): CompiledGrammar => ({
  id: `${doc.editype}/${doc.messageType}@${doc.version}/${tenantId ?? 'shared'}`,
  ...(tenantId === undefined ? {} : { tenantId }),
  editype: doc.editype,
  messageType: doc.messageType,
  version: doc.version,
  checksum: '',
  body: doc as unknown as CompiledGrammar['body'],
});
const DEMO_X12_SETTINGS: CompiledEnvelopeProfile['settings'] = {
  editype: 'x12',
  authorizationQualifier: '00',
  authorizationInformation: 'NONE',
  securityQualifier: '00',
  securityInformation: 'NONE',
  senderQualifier: 'ZZ',
  senderId: 'DEMORECEIVER',
  receiverQualifier: 'ZZ',
  receiverId: 'DEMOSENDER',
  repetitionSeparator: '^',
  version: '00501',
  acknowledgementRequested: false,
  separators: { element: '*', component: ':', segment: '~' },
  applicationSenderCode: 'RECVAPP',
  applicationReceiverCode: 'SENDAPP',
  gsVersion: '005010',
};
/** One group of one demo set from BUYER (ISA06 DEMOSENDER). */
const DEMO_X12_FILE = [
  'ISA*00*          *00*          *ZZ*DEMOSENDER     *ZZ*DEMORECEIVER   *261224*0930*^*00501*000000007*0*P*:',
  'GS*ZZ*SENDAPP*RECVAPP*20261224*0930*11*X*005010',
  'ST*ZZ1*0001',
  'ZHD*PO-1*20261224',
  'ZLN*1*SKU:A*3',
  'ZTT*1',
  'SE*5*0001',
  'GE*1*11',
  'IEA*1*000000007',
]
  .map((s) => `${s}~`)
  .join('');

describe('WP-522b Q-338 bundles carry the acknowledgement leg by route code and seq', () => {
  const A = randomUUID();
  const B = randomUUID();
  const C = randomUUID();
  const D = randomUUID();
  const E = randomUUID();
  const F = randomUUID();
  const slugs = {
    [A]: 'ack-a',
    [B]: 'ack-b',
    [C]: 'ack-c',
    [D]: 'ack-d',
    [E]: 'ack-e',
    [F]: 'ack-f',
  } as Record<string, string>;
  const a = {
    in: randomUUID(),
    out1: randomUUID(),
    out2: randomUUID(),
    route: randomUUID(),
    leg1: randomUUID(),
    leg2: randomUUID(),
    buyer: randomUUID(),
    watcher: randomUUID(),
  };
  const ack997 = (outboundLegId: string) => ({
    acknowledgement: { kind: 'x12-997', when: 'always', outboundLegId },
  });
  const as = async (tenantId: string) => ({
    ...(await asUser('admin')),
    'x-spur-tenant': slugs[tenantId] as string,
  });
  /** The tenant's leg of route R with this seq, and its channel's code. */
  const legOf = async (tenantId: string, seq: number) =>
    (
      await rows(
        tenantId,
        sql`SELECT o.id, c.code AS channel FROM route_outbound o JOIN route r ON r.id = o.route_id
            JOIN channel c ON c.id = o.channel_id WHERE r.code = 'R' AND o.seq = ${seq}`,
      )
    )[0] as { id: string; channel: string } | undefined;
  const ackLegIdIn = async (tenantId: string, code: string) =>
    (
      await rows(
        tenantId,
        sql`SELECT attributes->'acknowledgement'->>'outboundLegId' AS leg FROM partner WHERE code = ${code}`,
      )
    )[0]?.leg;
  async function exportFrom(tenantId: string, scope: object) {
    const result = await gql(yoga, EXPORT, await as(tenantId), { scope });
    expect(result.body.errors).toBeUndefined();
    const bundle = result.body.data.exportConfig.bundle;
    return { bundle, bytes: await rawBundle(tenantId, bundle.id) };
  }
  async function previewAndApply(tenantId: string, bytes: Uint8Array) {
    const key = await stage(tenantId, bytes);
    const preview = await gql(yoga, PREVIEW, await as(tenantId), { k: key });
    expect(preview.body.errors).toBeUndefined();
    const { diffHash, changes } = preview.body.data.previewConfigImport;
    const applied = await gql(yoga, APPLY, await as(tenantId), { k: key, h: diffHash });
    expect(applied.body.data.applyConfigImport.errors).toEqual([]);
    return { key, changes: changes as { entityType: string; code: string; action: string }[] };
  }
  const changesOf = async (tenantId: string, key: string) => {
    const again = await gql(yoga, PREVIEW, await as(tenantId), { k: key });
    expect(again.body.errors).toBeUndefined();
    return again.body.data.previewConfigImport.changes;
  };

  /**
   * WP-522b AC7, WP-522c AC3: the engine's parse stage reads a BUYER file received on route R's
   * inbound channel of this tenant; returns the acknowledgement files it writes and their channel.
   */
  async function acksOfBuyerFile(tenantId: string) {
    // The memory adapter set, with the tenant's rows compiled as the publish compiles them. Its
    // routes, legs, channels and partner attributes come from the import unchanged. The bundle of A
    // carries no grammar, identifier or envelope profile (AC6 applies route R alone), so the
    // snapshot adds what any file needs to be read and answered: the demo transaction set,
    // a tenant 997 grammar (Q-258), BUYER's X12 sender id, a receiving partner of our own and a
    // tenant X12 envelope profile.
    const adapters = createAdapters('memory', {});
    const compiled = await compileTenantConfig(app.db, tenantId, clock);
    await adapters.configSnapshots.publish(tenantId, {
      ...compiled,
      grammars: [...compiled.grammars, grammarRow(DEMO_SET), grammarRow(DEMO_997, tenantId)],
      envelopeProfiles: [
        ...compiled.envelopeProfiles,
        { id: randomUUID(), editype: 'x12', settings: DEMO_X12_SETTINGS },
      ],
      partners: [
        ...compiled.partners.map((p) =>
          p.code === 'BUYER'
            ? { ...p, identifiers: [{ standard: 'x12', qualifier: 'ZZ', value: 'DEMOSENDER' }] }
            : p,
        ),
        {
          id: randomUUID(),
          code: 'SELF',
          name: 'SELF',
          isSelf: true,
          ackSlaMinutes: 60,
          attributes: {},
          identifiers: [{ standard: 'x12', qualifier: 'ZZ', value: 'DEMORECEIVER' }],
          groupIds: [],
        },
      ],
    });
    const [inChannel] = await rows(tenantId, sql`SELECT id FROM channel WHERE code = 'IN'`);

    // A received file on route R's inbound channel, as the receive stage leaves it.
    const id = randomUUID();
    const runId = randomUUID();
    const bytes = Buffer.from(DEMO_X12_FILE, 'utf8');
    const key = `t/${tenantId}/in/2026/12/24/${id}`;
    await adapters.blobs.put(key, bytes, {
      tenantId,
      artifactId: id,
      contentType: 'application/octet-stream',
    });
    await adapters.tracking.createArtifact(tenantId, {
      id,
      kind: 'file',
      direction: 'in',
      stage: 'received',
      runId,
      channelId: inChannel?.id as string,
      blob: { key, offset: 0, length: bytes.length },
    });

    // The engine's own process queue handler runs the parse stage, where `acknowledge` runs.
    const lines = captureLogger();
    const handlers = createEngineHandlers({
      adapters,
      channels: apiChannelRegistry({
        ...offlineChannelClients,
        clock,
        localdir: false,
        destinations: { enforce: false, allowedNetworks: [] },
      }),
      log: lines,
      metrics: () => {},
    });
    const failed = await handlers.process([
      {
        messageId: 'm1',
        receiveCount: 1,
        job: {
          tenantId,
          artifactId: id,
          stage: 'received',
          attempt: 0,
          runId,
          traceparent: '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01',
        },
      },
    ]);
    expect(failed).toEqual([]);

    const children = async (parentId: string) => {
      const page = await adapters.tracking.listChildren(tenantId, parentId, {});
      const found = await Promise.all(
        page.items.map((c) => adapters.tracking.getArtifact(tenantId, c.childId)),
      );
      return found.filter((c) => c !== null);
    };
    const acks = [];
    for (const doc of await children(id)) {
      if (doc.direction === 'out') acks.push(...(await children(doc.id)));
    }
    return acks.map((f) => ({ messageType: f.messageType, channelId: f.channelId }));
  }

  beforeAll(async () => {
    for (const t of [A, B, C, D, E, F]) {
      await withTenant(owner.db, t, async (tx) => {
        await tx.insert(tenant).values({
          id: t,
          slug: slugs[t] as string,
          name: slugs[t] as string,
          settings: {},
          createdAt: new Date(),
        });
        await tx.insert(membership).values({ tenantId: t, userId: U.admin, role: 'admin' });
      });
    }
    // Tenant A: route R with two outbound legs; BUYER and WATCHER acknowledge on leg 2.
    await withTenant(owner.db, A, async (tx) => {
      const ch = (id: string, code: string, direction: 'in' | 'out') => ({
        id,
        tenantId: A,
        code,
        name: code,
        direction,
        type: 'sftp',
        settings: sftpSettings(`${code.toLowerCase()}.example`, direction),
        timezone: 'UTC',
        archive: false,
        active: true,
      });
      await tx
        .insert(channel)
        .values([ch(a.in, 'IN', 'in'), ch(a.out1, 'OUT-1', 'out'), ch(a.out2, 'OUT-2', 'out')]);
      await tx.insert(route).values({
        id: a.route,
        tenantId: A,
        code: 'R',
        name: 'R',
        mode: 'translate',
        active: true,
        settings: {},
      });
      await tx.insert(routeInbound).values({
        id: randomUUID(),
        tenantId: A,
        routeId: a.route,
        channelId: a.in,
        editype: 'x12',
        unknownPartnerPolicy: 'error',
        seq: 1,
      });
      await tx.insert(routeOutbound).values(
        [
          [a.leg1, a.out1, 1],
          [a.leg2, a.out2, 2],
        ].map(([id, channelId, seq]) => ({
          id: id as string,
          tenantId: A,
          routeId: a.route,
          channelId: channelId as string,
          mergePolicy: { kind: 'none' },
          seq: seq as number,
        })),
      );
      await tx.insert(partner).values(
        [
          [a.buyer, 'BUYER'],
          [a.watcher, 'WATCHER'],
        ].map(([id, code]) => ({
          id: id as string,
          tenantId: A,
          code: code as string,
          name: code as string,
          isSelf: false,
          active: true,
          attributes: ack997(a.leg2),
        })),
      );
    });
  });

  describe('AC1 AC2 AC7 AC8 a round trip into an empty tenant', () => {
    let exported: Awaited<ReturnType<typeof exportFrom>>;
    let imported: Awaited<ReturnType<typeof previewAndApply>>;

    beforeAll(async () => {
      exported = await exportFrom(A, { all: true });
      imported = await previewAndApply(B, exported.bytes);
    }, 30_000);

    it('Q-338 AC2 REQ-DB-006 the archive holds { route, seq } and no tenant-specific id', () => {
      const files = unzipSync(exported.bytes);
      const partners = JSON.parse(text(files['partners.json']));
      expect(partners.map((p: { attributes: unknown }) => p.attributes)).toEqual([
        {
          acknowledgement: { kind: 'x12-997', when: 'always', outboundLeg: { route: 'R', seq: 2 } },
        },
        {
          acknowledgement: { kind: 'x12-997', when: 'always', outboundLeg: { route: 'R', seq: 2 } },
        },
      ]);
      const all = Object.values(files).map(text).join('\n');
      expect(all).not.toContain('outboundLegId');
      for (const leaked of [A, ...Object.values(a)]) expect(all).not.toContain(leaked);
    });

    it('Q-338 AC1 REQ-ACK-002 REQ-API-009 B holds its own leg 2 of R, and a second preview is empty', async () => {
      const leg2 = await legOf(B, 2);
      expect(leg2?.id).not.toBe(a.leg2);
      expect(await ackLegIdIn(B, 'BUYER')).toBe(leg2?.id);
      expect(await ackLegIdIn(B, 'WATCHER')).toBe(leg2?.id);
      expect(await changesOf(B, imported.key)).toEqual([]);
      expect(await configOf(B)).toEqual(await configOf(A));
    });

    it('Q-338 AC7 REQ-ACK-002 WP-317 the engine parse stage sends the 997 of a BUYER file on leg 2 (OUT-2)', async () => {
      const [out2] = await rows(B, sql`SELECT id FROM channel WHERE code = 'OUT-2'`);
      const leg2 = await legOf(B, 2);
      expect(await acksOfBuyerFile(B)).toEqual([{ messageType: '997', channelId: out2?.id }]);
      expect(leg2?.channel).toBe('OUT-2');
    });

    it('Q-338 AC8 REQ-API-008 REQ-SEC-001 the apply is audited per partner and reads only B', async () => {
      const audited = await rows(
        B,
        sql`SELECT entity_type, after->>'code' AS code FROM audit_event
            WHERE action = 'applyConfigImport' AND entity_type = 'partner' ORDER BY 2`,
      );
      expect(audited).toEqual([
        { entity_type: 'partner', code: 'BUYER' },
        { entity_type: 'partner', code: 'WATCHER' },
      ]);
      // Under B's row-level security A's legs are invisible, and no partner of B names one.
      const legs = await withTenant(app.db, B, async (tx) =>
        (await tx.execute(sql`SELECT id FROM route_outbound`)).rows.map((r) => r.id),
      );
      expect(legs).toHaveLength(2);
      expect(legs).not.toContain(a.leg2);
      expect(
        await rows(
          B,
          sql`SELECT count(*)::int AS n FROM partner WHERE attributes::text LIKE ${`%${a.leg2}%`}`,
        ),
      ).toEqual([{ n: 0 }]);
    });

    it('Q-338 AC8 section 15 a developer of B cannot preview or apply', async () => {
      const developer = { ...(await asUser('developer')), 'x-spur-tenant': slugs[B] as string };
      for (const op of [
        `mutation { previewConfigImport(uploadKey: "${imported.key}") { diffHash } }`,
        `mutation { applyConfigImport(uploadKey: "${imported.key}", expectedDiffHash: "h") { run { id } } }`,
      ]) {
        expect(codes((await gql(yoga, op, developer)).body)).toContain('FORBIDDEN');
      }
    });
  });

  describe('AC4 AC5 a leg that cannot be resolved is refused and nothing is applied', () => {
    const meta = () => ({
      bundleId: randomUUID(),
      sourceTenant: 'ack-b',
      sourceEnv: 'test',
      exportedAt: new Date().toISOString(),
      scope: 'selected' as const,
    });
    const withBuyerAck = async (acknowledgement: object) => {
      const entities = await configOf(B);
      entities.partners = entities.partners.map((p) =>
        p.code === 'BUYER' ? { ...p, name: 'Buyer renamed', attributes: { acknowledgement } } : p,
      );
      return entities;
    };
    async function expectRefused(entities: Awaited<ReturnType<typeof configOf>>, message: string) {
      const key = await stage(B, buildBundleArchive(entities, meta()).bytes);
      const before = await configOf(B);
      const audit = await rows(B, sql`SELECT count(*)::int AS n FROM audit_event`);
      const preview = await gql(yoga, PREVIEW, await as(B), { k: key });
      expect(preview.body.errors).toMatchObject([
        { message: expect.stringContaining(message), extensions: { code: 'BAD_USER_INPUT' } },
      ]);
      // The hash a preview would have given, so apply reaches its writes.
      const hash = diffHashOf(configDiff(entities, before, 'selected'));
      const apply = await gql(yoga, APPLY, await as(B), { k: key, h: hash });
      const added = await expectApplyRefused(B, apply.body.data.applyConfigImport, message);
      expect(await configOf(B)).toEqual(before);
      expect(await rows(B, sql`SELECT count(*)::int AS n FROM audit_event`)).toEqual([
        { n: (audit[0] as { n: number }).n + added },
      ]);
    }

    it.each([
      ['X', 2],
      ['R', 9],
    ])(
      'Q-338 AC4 a partner naming route %s seq %i is a UserError naming partner and route',
      async (r, seq) => {
        const entities = await withBuyerAck({
          kind: 'x12-997',
          when: 'always',
          outboundLeg: { route: r, seq },
        });
        await expectRefused(
          entities,
          `partners BUYER: the acknowledgement leg names route ${r} seq ${seq}`,
        );
      },
    );

    it('Q-338 AC5 a bundle carrying a raw outboundLegId is a UserError', async () => {
      const leg2 = await legOf(B, 2);
      const entities = await withBuyerAck({
        kind: 'x12-997',
        when: 'always',
        outboundLegId: leg2?.id,
      });
      await expectRefused(entities, 'partners BUYER names its acknowledgement leg by id');
    });
  });

  describe('AC6 a selected export of the partner alone', () => {
    it('Q-338 AC6 SPEC-Q-380 brings route R and its channels, and applies into an empty tenant', async () => {
      const { bundle, bytes } = await exportFrom(A, { partnerIds: [a.buyer] });
      expect(bundle.manifest).toMatchObject({
        scope: 'selected',
        counts: { partners: 1, routes: 1, channels: 3 },
      });
      const { key } = await previewAndApply(C, bytes);
      expect(await ackLegIdIn(C, 'BUYER')).toBe((await legOf(C, 2))?.id);
      expect(await changesOf(C, key)).toEqual([]);
    });
  });

  describe('AC3 re-applying a tenant own bundle that replaces route R', () => {
    it('Q-338 AC3 every partner on R points at the new leg 2, also one not in the bundle', async () => {
      // A selected bundle of BUYER (and so R); WATCHER is left out of it.
      const { bytes } = await exportFrom(A, { partnerIds: [a.buyer] });
      // R changes after the export, so the import replaces it and its leg ids.
      await withTenant(owner.db, A, (tx) =>
        tx.update(route).set({ name: 'R changed' }).where(eq(route.id, a.route)),
      );
      const { key, changes } = await previewAndApply(A, bytes);
      expect(changes.map((c) => `${c.action} ${c.entityType} ${c.code}`)).toEqual([
        'UPDATE route R',
      ]);
      const leg2 = await legOf(A, 2);
      expect(leg2?.id).not.toBe(a.leg2);
      expect(await ackLegIdIn(A, 'BUYER')).toBe(leg2?.id);
      expect(await ackLegIdIn(A, 'WATCHER')).toBe(leg2?.id);
      expect(await changesOf(A, key)).toEqual([]);
    });
  });

  describe('WP-522c Q-380 a replaced route that loses the seq of a partner leg', () => {
    // Tenant E: A's configuration imported, then KEEPER acknowledging on leg 1 of R. The bundle
    // carries R with leg 1 only and no partner, so BUYER and WATCHER (leg 2) lose their leg.
    let key: string;
    type Image = { attributes: { acknowledgement: Record<string, unknown> } };
    let changes: {
      entityType: string;
      code: string;
      action: string;
      before: Image | null;
      after: Image | null;
    }[];
    let diffHash: string;
    let auditBefore: number;

    beforeAll(async () => {
      const { bytes } = await exportFrom(A, { all: true });
      await previewAndApply(E, bytes);
      const leg1 = await legOf(E, 1);
      await withTenant(owner.db, E, (tx) =>
        tx.insert(partner).values({
          id: randomUUID(),
          tenantId: E,
          code: 'KEEPER',
          name: 'Keeper',
          isSelf: false,
          active: true,
          attributes: ack997(leg1?.id as string),
        }),
      );
      const entities = await configOf(E);
      entities.partners = [];
      entities.routes = entities.routes.map((r) => ({
        ...r,
        outbound: (r.outbound as { seq: number }[]).filter((l) => l.seq !== 2),
      }));
      key = await stage(
        E,
        buildBundleArchive(entities, {
          bundleId: randomUUID(),
          sourceTenant: 'ack-e',
          sourceEnv: 'test',
          exportedAt: new Date().toISOString(),
          scope: 'selected',
        }).bytes,
      );
      const preview = await gql(yoga, PREVIEW, await as(E), { k: key });
      expect(preview.body.errors).toBeUndefined();
      ({ changes, diffHash } = preview.body.data.previewConfigImport);
      auditBefore = (
        (await rows(E, sql`SELECT count(*)::int AS n FROM audit_event`))[0] as { n: number }
      ).n;
    }, 30_000);

    it('Q-380 AC1 AC4 a lost acknowledgement leg is cleared and listed as an update', () => {
      expect(changes.map((c) => `${c.action} ${c.entityType} ${c.code}`)).toEqual([
        'UPDATE partner BUYER',
        'UPDATE partner WATCHER',
        'UPDATE route R',
      ]);
      const buyer = changes[0];
      expect(buyer?.before?.attributes.acknowledgement.outboundLeg).toEqual({ route: 'R', seq: 2 });
      expect(buyer?.after?.attributes).toEqual({
        acknowledgement: { kind: 'x12-997', when: 'always' },
      });
      expect(changes.some((c) => c.code === 'KEEPER')).toBe(false);
    });

    it('Q-380 AC8 section 15 a developer of E cannot preview or apply', async () => {
      const developer = { ...(await asUser('developer')), 'x-spur-tenant': slugs[E] as string };
      for (const op of [
        `mutation { previewConfigImport(uploadKey: "${key}") { diffHash } }`,
        `mutation { applyConfigImport(uploadKey: "${key}", expectedDiffHash: "${diffHash}") { run { id } } }`,
      ]) {
        expect(codes((await gql(yoga, op, developer)).body)).toContain('FORBIDDEN');
      }
    });

    it('Q-380 WP-522c stale previews: one taken before a partner changed is refused', async () => {
      const [watcher] = await rows(E, sql`SELECT name FROM partner WHERE code = 'WATCHER'`);
      await withTenant(owner.db, E, (tx) =>
        tx.update(partner).set({ name: 'Watcher 2' }).where(eq(partner.code, 'WATCHER')),
      );
      const stale = await gql(yoga, APPLY, await as(E), { k: key, h: diffHash });
      expect(stale.body.data.applyConfigImport.errors).toMatchObject([{ code: 'CONFLICT' }]);
      expect(await legOf(E, 2)).toBeDefined();
      await withTenant(owner.db, E, (tx) =>
        tx
          .update(partner)
          .set({ name: (watcher as { name: string }).name })
          .where(eq(partner.code, 'WATCHER')),
      );
    });

    it('Q-380 AC2 AC4 AC8 REQ-API-008 REQ-API-009 REQ-SEC-001 the apply clears the leg, audits each partner and reads only E', async () => {
      const aBuyerLeg = await ackLegIdIn(A, 'BUYER');
      const applied = await gql(yoga, APPLY, await as(E), { k: key, h: diffHash });
      expect(applied.body.data.applyConfigImport.errors).toEqual([]);
      expect(await legOf(E, 2)).toBeUndefined();
      expect(await ackLegIdIn(E, 'BUYER')).toBeNull();
      expect(await ackLegIdIn(E, 'WATCHER')).toBeNull();
      // AC4: KEEPER's leg 1 is still on R, so it is re-pointed to the new leg 1.
      expect(await ackLegIdIn(E, 'KEEPER')).toBe((await legOf(E, 1))?.id);
      const audited = await rows(
        E,
        sql`SELECT entity_type, after->>'code' AS code,
                   after->'attributes'->'acknowledgement' ? 'outboundLeg' AS leg
            FROM audit_event WHERE action = 'applyConfigImport' AND before IS NOT NULL
            AND entity_type = 'partner' ORDER BY 2`,
      );
      expect(audited).toEqual([
        { entity_type: 'partner', code: 'BUYER', leg: false },
        { entity_type: 'partner', code: 'WATCHER', leg: false },
      ]);
      // Two partner updates, the route update and the summary event.
      expect(await rows(E, sql`SELECT count(*)::int AS n FROM audit_event`)).toEqual([
        { n: auditBefore + 4 },
      ]);
      expect(await changesOf(E, key)).toEqual([]);
      // Tenant A is untouched, and no partner of E names a leg of A.
      expect(await ackLegIdIn(A, 'BUYER')).toBe(aBuyerLeg);
      expect(await legOf(A, 2)).toBeDefined();
      expect(
        await rows(
          E,
          sql`SELECT count(*)::int AS n FROM partner WHERE attributes::text LIKE ${`%${aBuyerLeg}%`}`,
        ),
      ).toEqual([{ n: 0 }]);
    });

    it('Q-380 AC3 REQ-ACK-002 after the apply a BUYER file is acknowledged on the reply leg', async () => {
      const [out1] = await rows(E, sql`SELECT id FROM channel WHERE code = 'OUT-1'`);
      // No leg in BUYER's settings: the route's first matching outbound leg, leg 1 (OUT-1).
      expect(await acksOfBuyerFile(E)).toEqual([{ messageType: '997', channelId: out1?.id }]);
    });

    it('Q-380 AC5 a listed partner naming a seq its route in the bundle lacks is still refused', async () => {
      const entities = await configOf(E);
      entities.partners = entities.partners
        .filter((p) => p.code === 'KEEPER')
        .map((p) => ({
          ...p,
          attributes: {
            acknowledgement: {
              kind: 'x12-997',
              when: 'always',
              outboundLeg: { route: 'R', seq: 2 },
            },
          },
        }));
      const before = await configOf(E);
      const bad = await stage(
        E,
        buildBundleArchive(entities, {
          bundleId: randomUUID(),
          sourceTenant: 'ack-e',
          sourceEnv: 'test',
          exportedAt: new Date().toISOString(),
          scope: 'selected',
        }).bytes,
      );
      const message = 'partners KEEPER: the acknowledgement leg names route R seq 2';
      const preview = await gql(yoga, PREVIEW, await as(E), { k: bad });
      expect(preview.body.errors).toMatchObject([
        { message: expect.stringContaining(message), extensions: { code: 'BAD_USER_INPUT' } },
      ]);
      const hash = diffHashOf(configDiff(entities, before, 'selected'));
      const apply = await gql(yoga, APPLY, await as(E), { k: bad, h: hash });
      await expectApplyRefused(E, apply.body.data.applyConfigImport, message);
      expect(await configOf(E)).toEqual(before);
    });
  });

  it('Q-338 a dangling leg is exported without the field', async () => {
    await withTenant(owner.db, D, (tx) =>
      tx.insert(partner).values({
        id: randomUUID(),
        tenantId: D,
        code: 'LOST',
        name: 'Lost',
        isSelf: false,
        active: true,
        attributes: ack997(randomUUID()),
      }),
    );
    const read = await withTenant(app.db, D, (tx) =>
      createBundlesRepository().readConfig(tx, D, {
        all: true,
        partnerIds: [],
        channelIds: [],
        routeIds: [],
        ruleIds: [],
        grammarIds: [],
        mappingIds: [],
        codeListIds: [],
      }),
    );
    if (!read.ok) throw new Error('expected ok');
    expect(read.danglingAckLegs).toEqual(['LOST']);
    expect(read.entities.partners[0]?.attributes).toEqual({
      acknowledgement: { kind: 'x12-997', when: 'always' },
    });
  });

  describe('WP-522c Q-380 the manifest lists dangling acknowledgement legs', () => {
    it('Q-380 AC6 REQ-API-008 a dangling leg is a manifest warning in the archive, the row and the audit', async () => {
      const first = await exportFrom(D, { all: true });
      const second = await exportFrom(D, { all: true });
      const warnings = { danglingAckLegs: ['LOST'] };
      expect(first.bundle.manifest.warnings).toEqual(warnings);
      expect(JSON.parse(text(unzipSync(first.bytes)['manifest.json'])).warnings).toEqual(warnings);
      expect(
        await rows(
          D,
          sql`SELECT manifest->'warnings' AS w FROM config_bundle WHERE id = ${first.bundle.id}`,
        ),
      ).toEqual([{ w: warnings }]);
      expect(
        await rows(
          D,
          sql`SELECT after->'manifest'->'warnings' AS w FROM audit_event
              WHERE action = 'exportConfig' AND entity_id = ${first.bundle.id}`,
        ),
      ).toEqual([{ w: warnings }]);
      // Section 3: two exports of the same configuration differ only in bundle id and time.
      const { bundleId: _a, exportedAt: _ta, ...restA } = first.bundle.manifest;
      const { bundleId: _b, exportedAt: _tb, ...restB } = second.bundle.manifest;
      expect(restA).toEqual(restB);
      const fa = unzipSync(first.bytes);
      const fb = unzipSync(second.bytes);
      for (const name of Object.keys(fa).filter((n) => n !== 'manifest.json')) {
        expect(fa[name]).toEqual(fb[name]);
      }
    });

    it('Q-380 AC6 an export with no dangling leg has no warnings key', async () => {
      const { bundle, bytes } = await exportFrom(A, { all: true });
      expect('warnings' in bundle.manifest).toBe(false);
      expect(text(unzipSync(bytes)['manifest.json'])).not.toContain('warnings');
    });

    it('Q-380 AC7 a bundle with warnings reads back with the list, previews and applies', async () => {
      const { bytes } = await exportFrom(D, { all: true });
      const read = readBundleArchive(bytes);
      expect(read.ok && read.manifest).toMatchObject({
        formatVersion: 1,
        warnings: { danglingAckLegs: ['LOST'] },
      });
      const { key, changes } = await previewAndApply(F, bytes);
      expect(changes.map((c) => `${c.action} ${c.entityType} ${c.code}`)).toEqual([
        'CREATE partner LOST',
      ]);
      expect(await ackLegIdIn(F, 'LOST')).toBeNull();
      expect(await changesOf(F, key)).toEqual([]);
    });
  });
});
