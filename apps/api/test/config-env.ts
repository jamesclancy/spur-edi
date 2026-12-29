import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import {
  createMemoryTrackingStore,
  MemoryBlobStore,
  MemoryConfigSnapshots,
  MemoryMailer,
  MemorySearchIndex,
  MemorySecretStore,
  OidcTokenVerifier,
  OidcUserinfoClient,
} from '@spur/adapters-local';
import type { DestinationPolicy, DestinationResolver } from '@spur/channels';
import {
  createFakeInboundAdapter,
  createFakeOutboundAdapter,
  FakeRemote,
} from '@spur/channels/testing';
import {
  createAuditRepository,
  createDbClient,
  createIdentityRepository,
  createMembersRepository,
  type DbClient,
  migrateUp,
  SEED_IDS,
  seed,
  withTenant,
} from '@spur/db';
import { grammar } from '@spur/db/schema';
import { canonicalJson, type GrammarFormat, parseGrammar, sha256Hex } from '@spur/grammar';
import { type SQL, sql } from 'drizzle-orm';
import pg from 'pg';
import { dbAuditWriter } from '../src/audit.ts';
import { createAuthenticator } from '../src/auth.ts';
import { apiChannelRegistry } from '../src/channel-registry.ts';
import { createApiServer } from '../src/server.ts';
import { inlineImportRunner } from '../src/sources/bundle-import-runner.ts';
import { realSources } from '../src/sources/index.ts';
import type { ScheduleSync } from '../src/sources/schedules.ts';
import { databaseMfaPolicy } from '../src/sources/tenant-settings.ts';
import { captureLogger, offlineChannelClients } from './fakes.ts';
import type { IntegrationEnv } from './global-setup.ts';

// The WP-503 integration environment: a fresh database on the Testcontainers Postgres (WP-005
// migrations and seed, the API as spur_app under RLS), the six sample grammar packs as shared
// grammars, the memory blob store and snapshots, the real script runtime and mock-oauth2-server
// tokens.

export const T = SEED_IDS.tenants;
export const U = SEED_IDS.users;
export type Role = 'admin' | 'developer' | 'operator' | 'viewer';

const packs = new URL('../../../packages/grammar-packs/samples/', import.meta.url);
export const fixtures = new URL('../../../packages/test-fixtures/', import.meta.url);
export const readFixture = (path: string) => readFileSync(new URL(path, fixtures));

/** The sample grammar pack of each v1 editype. */
export const PACKS = {
  edifact: 'edifact/ORDERS_D96A.sample.yaml',
  x12: 'x12/ZZ_DEMO_ORDER.sample.yaml',
  csv: 'csv/acme_order_v1.sample.yaml',
  fixed: 'fixed/acme_order_v1.sample.yaml',
  xml: 'xml/acme_order_v1.sample.yaml',
  json: 'json/acme_order_v1.sample.json',
} as const;

export interface ConfigEnv {
  owner: DbClient;
  app: DbClient;
  blobs: MemoryBlobStore;
  snapshots: MemoryConfigSnapshots;
  secrets: MemorySecretStore;
  remote: FakeRemote;
  /** The tracking store behind the sources: channel health entries (WP-608g). */
  tracking: ReturnType<typeof createMemoryTrackingStore>;
  logger: ReturnType<typeof captureLogger>;
  yoga: ReturnType<typeof createApiServer>;
  /** Shared pack grammar ids by editype. */
  shared: Record<keyof typeof PACKS, string>;
  /** The clock of every store and source; a test may replace `now` to hold time still. */
  clock: { now: () => Date };
  close(): Promise<void>;
}

export async function startConfigEnv(
  env: IntegrationEnv,
  prefix: string,
  /** The API's schedule sync (WP-309c); off when absent, as under `local` and `memory`. */
  schedules?: ScheduleSync,
  /** The destination policy and resolver of the channel registry (WP-531); off when absent. */
  channels: { destinations: DestinationPolicy; resolve?: DestinationResolver } = {
    destinations: { enforce: false, allowedNetworks: [] },
  },
  /** CR-042: alert webhook URLs must be https, as under runtime `aws`. */
  httpsWebhooksOnly = false,
  /**
   * WP-720: how `applyConfigImport` runs the import. Default `wait`, so a test reads the ended
   * run in the answer; `after-response` is the local API's runner.
   */
  options: { imports?: 'wait' | 'after-response' } = {},
): Promise<ConfigEnv> {
  const clock = { now: () => new Date() };
  const database = `${prefix}_${randomBytes(6).toString('hex')}`;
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
  const owner = createDbClient({
    ...base,
    database,
    user: 'spur_owner',
    password: env.pg.ownerPassword,
  });
  const migrator = await owner.pool.connect();
  await migrateUp(migrator);
  migrator.release();
  await seed(owner.db);
  const shared = {} as Record<keyof typeof PACKS, string>;
  // Shared packs (tenant_id null) are written by the owner role only (Q-004).
  for (const [editype, path] of Object.entries(PACKS) as [keyof typeof PACKS, string][]) {
    const format: GrammarFormat = path.endsWith('.json') ? 'json' : 'yaml';
    const doc = parseGrammar(readFileSync(new URL(path, packs), 'utf8'), format);
    shared[editype] = randomUUID();
    await owner.db.insert(grammar).values({
      id: shared[editype],
      tenantId: null,
      editype: doc.editype,
      messageType: doc.messageType,
      version: doc.version,
      status: 'published',
      extendsId: null,
      body: doc,
      checksum: sha256Hex(canonicalJson(doc)),
    });
  }
  const app = createDbClient({ ...base, database, user: 'spur_app', password: env.pg.appPassword });
  const blobs = new MemoryBlobStore({ clock });
  const snapshots = new MemoryConfigSnapshots();
  const logger = captureLogger();
  const secrets = new MemorySecretStore({ logger });
  const tracking = createMemoryTrackingStore({ clock });
  const channelRegistry = apiChannelRegistry({
    ...offlineChannelClients,
    clock,
    localdir: false,
    ...channels,
  });
  // The WP-401 test adapter: channel type `fake`, both directions.
  const remote = new FakeRemote({ clock });
  channelRegistry.registerInbound(createFakeInboundAdapter(remote));
  channelRegistry.registerOutbound(createFakeOutboundAdapter(remote));
  const yoga = createApiServer({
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
      db: app.db,
      tracking,
      blobs,
      search: new MemorySearchIndex(),
      snapshots,
      clock,
      secrets,
      mailer: new MemoryMailer(),
      httpsWebhooksOnly,
      channelRegistry,
      destinations: channels.destinations,
      egressAddresses: ['203.0.113.7', '2001:db8::7'],
      ...(schedules === undefined ? {} : { schedules }),
      logger,
      importRunner: (execute) =>
        inlineImportRunner(execute, { wait: options.imports !== 'after-response', logger }),
    }),
    logger,
    ready: async () => true,
  });
  return {
    owner,
    app,
    blobs,
    snapshots,
    secrets,
    remote,
    tracking,
    logger,
    yoga,
    shared,
    clock,
    close: async () => {
      await app.close();
      await owner.close();
    },
  };
}

/** Request headers of a seeded user in a tenant, with a mock-oauth2-server token. */
export function headersFor(env: IntegrationEnv) {
  const tokens = new Map<string, string>();
  return async (role: Role, tenant = 'acme') => {
    const username = `${role}@spur.local`;
    let token = tokens.get(username);
    if (token === undefined) {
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
      token = ((await response.json()) as { access_token: string }).access_token;
      tokens.set(username, token);
    }
    return { authorization: `Bearer ${token}`, 'x-spur-tenant': tenant };
  };
}

export const codes = (body: { errors?: { extensions: { code: string } }[] }) =>
  body.errors?.map((e) => e.extensions.code);

/** Helpers that read the database as the owner and stage uploads. */
export function probes(ctx: () => ConfigEnv) {
  const rows = (tenantId: string, query: SQL) =>
    withTenant(ctx().owner.db, tenantId, async (tx) => (await tx.execute(query)).rows);
  return {
    rows,
    snapshotVersion: async (tenantId: string) =>
      Number(
        (await rows(tenantId, sql`select coalesce(max(version), 0) as v from config_snapshot`))[0]
          ?.v,
      ),
    auditCount: async (tenantId: string, action: string, entityId: string) =>
      Number(
        (
          await rows(
            tenantId,
            sql`select count(*) as n from audit_event where action = ${action} and entity_id = ${entityId}`,
          )
        )[0]?.n,
      ),
    lastAudit: async (tenantId: string, action: string, entityId: string) =>
      (
        await rows(
          tenantId,
          sql`select before, after, actor_id from audit_event where action = ${action} and entity_id = ${entityId} order by at desc limit 1`,
        )
      )[0] as {
        before: Record<string, unknown> | null;
        after: Record<string, unknown>;
        actor_id: string;
      },
    /** Stages bytes as `createUpload` would (Q-073) and returns the key. */
    stage: async (tenantId: string, purpose: string, bytes: Uint8Array | string) => {
      const id = randomUUID();
      const key = `t/${tenantId}/uploads/${purpose}/${id}`;
      const body = typeof bytes === 'string' ? new TextEncoder().encode(bytes) : bytes;
      await ctx().blobs.put(key, body, {
        tenantId,
        artifactId: id,
        contentType: 'application/octet-stream',
      });
      return key;
    },
  };
}
