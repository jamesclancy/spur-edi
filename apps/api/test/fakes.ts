import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import {
  MemoryBlobStore,
  MemoryMailer,
  MemorySecretStore,
  OidcTokenVerifier,
  type Userinfo,
  type UserinfoClient,
} from '@spur/adapters-local';
import {
  type ApiKeyAuthRow,
  type AppUserRow,
  generateApiKeyFor,
  hashApiKey,
  type IdentityRepository,
  type UserMembershipRow,
} from '@spur/db';
import { type Role, SpurError } from '@spur/domain';
import {
  type AuditWriter,
  createMockWorld,
  FIXTURE_IDS,
  type OperationLimits,
  type Principal,
  type Sources,
  type ToolCallAuditWriter,
} from '@spur/graphql';
import type { BlobStore } from '@spur/ports';
import {
  createLocalJWKSet,
  decodeJwt,
  exportJWK,
  generateKeyPair,
  type JWTPayload,
  SignJWT,
} from 'jose';
import { type Authenticator, createAuthenticator } from '../src/auth.ts';
import { type ApiChannelClients, apiChannelRegistry } from '../src/channel-registry.ts';
import { loadPersistedDocuments } from '../src/persisted-documents.ts';
import type { RateLimiter } from '../src/rate-limit.ts';
import { createApiServer } from '../src/server.ts';

export const NOW = new Date('2026-12-21T09:00:00Z');
export const clock = { now: () => NOW };
export const ISSUER = 'http://issuer.test/spur-local';
export const AUDIENCE = 'spur-api';

export const T = {
  acme: '01940000-0000-7000-8000-000000000001',
  globex: '01940000-0000-7000-8000-000000000002',
} as const;
export const U = {
  ada: '01940000-0000-7000-8000-000000000101',
  bob: '01940000-0000-7000-8000-000000000102',
} as const;
export const KEY_IDS = {
  viewerByAdmin: '01940000-0000-7000-8000-000000001301',
  revoked: '01940000-0000-7000-8000-000000001302',
  adminByAdmin: '01940000-0000-7000-8000-000000001303',
} as const;

const seconds = (d: Date) => Math.floor(d.getTime() / 1000);
const keyPair = await generateKeyPair('RS256');
export const keys = createLocalJWKSet({
  keys: [{ ...(await exportJWK(keyPair.publicKey)), kid: 'k1', alg: 'RS256' }],
});

/** A token signed by the test issuer; claims override the defaults. */
export function sign(claims: JWTPayload = {}, key = keyPair.privateKey): Promise<string> {
  return new SignJWT({
    sub: 'sub-ada',
    email: 'ada@acme.test',
    email_verified: true,
    name: 'Ada',
    iss: ISSUER,
    aud: AUDIENCE,
    exp: seconds(NOW) + 3600,
    ...claims,
  })
    .setProtectedHeader({ alg: 'RS256', kid: 'k1' })
    .sign(key);
}

export const verifier = new OidcTokenVerifier({ issuer: ISSUER, audience: AUDIENCE, keys, clock });

/**
 * A userinfo endpoint stand-in. By default it answers with the token's own claims, as the local
 * mock-oauth2-server does; `answer` overrides it per call. Records every call.
 */
export class FakeUserinfo implements UserinfoClient {
  calls: { token: string; subject: string }[] = [];
  answer: ((token: string, subject: string) => Promise<Userinfo>) | undefined;

  async fetchUserinfo(token: string, subject: string): Promise<Userinfo> {
    this.calls.push({ token, subject });
    if (this.answer) return this.answer(token, subject);
    const claims = decodeJwt(token);
    const verified = claims.email_verified;
    return {
      subject: String(claims.sub),
      ...(typeof claims.email === 'string' ? { email: claims.email } : {}),
      ...(verified === undefined ? {} : { emailVerified: verified === true }),
      ...(typeof claims.name === 'string' ? { name: claims.name } : {}),
    };
  }
}

/** An in-memory IdentityRepository: Ada is admin of acme and viewer of globex. */
export class FakeRepo implements IdentityRepository {
  users: AppUserRow[] = [
    { id: U.ada, oidcSubject: 'sub-ada', email: 'ada@acme.test', name: 'Ada' },
    { id: U.bob, oidcSubject: 'sub-bob', email: 'bob@acme.test', name: 'Bob' },
  ];
  memberships: {
    tenantId: string;
    userId: string;
    role: Role;
    /** The stored scope `me` shows (CR-090); `scopes` holds the resolved partner ids. */
    scope?: { partnerIds?: string[]; partnerGroupIds?: string[] } | null;
  }[] = [
    { tenantId: T.acme, userId: U.ada, role: 'admin' },
    { tenantId: T.globex, userId: U.ada, role: 'viewer' },
    { tenantId: T.acme, userId: U.bob, role: 'operator' },
  ];
  rawKeys: Record<keyof typeof KEY_IDS, string>;
  keys: (ApiKeyAuthRow & { lastUsedAt: Date | null })[];
  pingFails = false;
  /** Tenants whose `mfaRequired` setting is on (CR-041); none by default. */
  mfaTenants = new Set<string>();
  /** Tenants whose `mcpPayloadAccess` setting is on (CR-094); none by default. */
  mcpTenants = new Set<string>();
  /** Resolved partner scopes by `<tenantId>:<userId>` (REQ-SEC-015); none by default. */
  scopes = new Map<string, string[]>();
  /** Every `partnerScopeOf` call, as `<tenantId>:<userId>`. */
  scopeLookups: string[] = [];

  constructor() {
    this.rawKeys = {
      viewerByAdmin: generateApiKeyFor(KEY_IDS.viewerByAdmin),
      revoked: generateApiKeyFor(KEY_IDS.revoked),
      adminByAdmin: generateApiKeyFor(KEY_IDS.adminByAdmin),
    };
    const key = (name: keyof typeof KEY_IDS, scopes: string[], revokedAt: Date | null = null) => ({
      id: KEY_IDS[name],
      tenantId: T.acme,
      keyHash: hashApiKey(this.rawKeys[name]),
      scopes,
      createdBy: U.ada,
      revokedAt,
      lastUsedAt: null,
    });
    this.keys = [
      key('viewerByAdmin', ['viewer']),
      key('revoked', ['admin'], NOW),
      key('adminByAdmin', ['admin', 'viewer']),
    ];
  }

  async refreshProfile(oidcSubject: string, email: string, name: string) {
    const found = this.users.find((u) => u.oidcSubject === oidcSubject);
    if (found) Object.assign(found, { email, name });
  }
  async ensureUser(user: AppUserRow) {
    const found = this.users.find((u) => u.oidcSubject === user.oidcSubject);
    if (found) return { ...found };
    this.users.push(user);
    return { ...user };
  }
  async membershipsOfUser(userId: string): Promise<UserMembershipRow[]> {
    return this.memberships
      .filter((m) => m.userId === userId)
      .map((m) => ({
        tenantId: m.tenantId,
        tenantSlug: m.tenantId === T.acme ? 'acme' : 'globex',
        tenantName: m.tenantId === T.acme ? 'Acme' : 'Globex',
        role: m.role,
        scope: m.scope ?? null,
      }));
  }
  async apiKeyById(id: string) {
    return this.keys.find((k) => k.id === id) ?? null;
  }
  async roleOf(tenantId: string, userId: string) {
    return (
      this.memberships.find((m) => m.tenantId === tenantId && m.userId === userId)?.role ?? null
    );
  }
  async partnerScopeOf(tenantId: string, userId: string) {
    this.scopeLookups.push(`${tenantId}:${userId}`);
    const scope = this.scopes.get(`${tenantId}:${userId}`);
    return scope === undefined ? null : [...scope];
  }
  async touchApiKey(_: string, id: string, at: Date) {
    const key = this.keys.find((k) => k.id === id);
    if (key) key.lastUsedAt = at;
  }
  async usersByIds(tenantId: string, ids: readonly string[]) {
    const members = new Set(
      this.memberships.filter((m) => m.tenantId === tenantId).map((m) => m.userId),
    );
    return this.users.filter((u) => ids.includes(u.id) && members.has(u.id));
  }
  async mfaRequired(tenantId: string) {
    return this.mfaTenants.has(tenantId);
  }
  async mcpPayloadAccess(tenantId: string) {
    return this.mcpTenants.has(tenantId);
  }
  async ping() {
    if (this.pingFails) throw new Error('connection refused to 10.0.0.1 password=x');
  }
}

const offline = (): never => {
  throw new SpurError('CONFIG_INVALID', 'This test registry has no client for the type');
};
/** `s3` and `as2` clients for tests that never connect over them: every call is CONFIG_INVALID. */
export const offlineChannelClients: ApiChannelClients = {
  s3: { clientFactory: offline },
  as2: { transport: { startSend: offline, describeConnector: offline }, resolveObjectKey: offline },
};

/** What the channels area needs beside the database (WP-502). */
export const channelDeps = () => ({
  secrets: new MemorySecretStore(),
  // WP-804: invitation emails are captured, with links to a test console.
  mailer: new MemoryMailer(),
  consoleUrl: 'https://console.spur.test',
  channelRegistry: apiChannelRegistry({
    ...offlineChannelClients,
    clock,
    localdir: false,
    destinations: { enforce: false, allowedNetworks: [] },
  }),
});

export interface LogLine {
  message: string;
  data?: Record<string, unknown>;
}

export function captureLogger() {
  const lines: LogLine[] = [];
  const at = (message: string, data?: Record<string, unknown>) => {
    lines.push({ message, ...(data ? { data } : {}) });
  };
  return { lines, info: at, warn: at, error: at };
}

/** The fixture manifest, in the GraphQL Codegen client preset `persistedDocuments` format. */
export const MANIFEST = fileURLToPath(
  new URL('./fixtures/persisted-documents.json', import.meta.url),
);

/**
 * A document's SHA-256 hex hash: the API's manifest key, and the bare-hex form of the
 * `sha256:<hex>` id WP-506's codegen writes (Q-581).
 */
export const hashOf = (text: string) => createHash('sha256').update(text).digest('hex');

/** Base URL of the memory BlobStore's presigned URLs in tests. */
export const PRESIGN_BASE = 'http://blobs.test/presigned';

/**
 * A Yoga instance over the fake repository. The mock world's two fixture tenants are keyed by
 * the fake tenant ids, so tenant-scoped reads have data.
 */
export function testServer(
  options: {
    repo?: FakeRepo;
    production?: boolean;
    authenticator?: Authenticator;
    userinfo?: UserinfoClient;
    limits?: Partial<OperationLimits>;
    auditWriter?: AuditWriter;
    toolCallWriter?: ToolCallAuditWriter;
    sources?: (principal: Principal) => Partial<Sources>;
    blobs?: Pick<BlobStore, 'presignPut'>;
    /** Documents trusted beside the fixture manifest, for production-mode tests. */
    documents?: readonly string[];
    /** Manifest files loaded beside the fixture manifest, as `SPUR_PERSISTED_DOCUMENTS` lists them. */
    manifests?: readonly string[];
    /** WP-801: counts each authenticated request; none when absent. */
    rateLimiter?: RateLimiter;
    /** Documents of the MCP server's manifest (CR-094), trusted and recorded as MCP. */
    mcpDocuments?: readonly string[];
    /** OAuth client ids whose tokens are MCP requests (CR-094, `SPUR_MCP_CLIENT_IDS`). */
    mcpClientIds?: readonly string[];
  } = {},
) {
  const repo = options.repo ?? new FakeRepo();
  const logger = captureLogger();
  const world = createMockWorld();
  const [a, b] = FIXTURE_IDS.tenant;
  world.data = {
    [T.acme]: world.data[a as string],
    [T.globex]: world.data[b as string],
  } as typeof world.data;
  const persistedDocuments = new Map(
    loadPersistedDocuments([MANIFEST, ...(options.manifests ?? [])]),
  );
  for (const text of options.documents ?? []) persistedDocuments.set(hashOf(text), text);
  const mcpDocuments = new Set<string>();
  for (const text of options.mcpDocuments ?? []) {
    persistedDocuments.set(hashOf(text), text);
    mcpDocuments.add(hashOf(text));
  }
  const yoga = createApiServer({
    authenticator:
      options.authenticator ??
      createAuthenticator({
        verifier,
        repo,
        clock,
        userinfo: options.userinfo ?? new FakeUserinfo(),
        profiles: repo,
        mfaPolicy: repo,
      }),
    clock,
    production: options.production ?? false,
    persistedDocuments,
    mcpDocuments,
    mcpClientIds: new Set(options.mcpClientIds ?? []),
    blobs: options.blobs ?? new MemoryBlobStore({ clock, presignBaseUrl: PRESIGN_BASE }),
    ...(options.limits ? { limits: options.limits } : {}),
    ...(options.auditWriter ? { auditWriter: options.auditWriter } : {}),
    ...(options.toolCallWriter ? { toolCallWriter: options.toolCallWriter } : {}),
    ...(options.sources ? { sources: options.sources } : {}),
    ...(options.rateLimiter ? { rateLimiter: options.rateLimiter } : {}),
    logger,
    world,
    ready: async () => {
      await repo.ping();
      return true;
    },
  });
  return { yoga, repo, logger, world };
}

/** POSTs one GraphQL operation to the Yoga instance in process. */
export async function gql(
  yoga: ReturnType<typeof createApiServer>,
  query: string | { documentId: string; operationName?: string },
  headers: Record<string, string> = {},
  variables: Record<string, unknown> = {},
) {
  const document = typeof query === 'string' ? { query } : query;
  const response = await yoga.fetch('http://api.test/graphql', {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify({ ...document, variables }),
  });
  // biome-ignore lint/suspicious/noExplicitAny: results are read dynamically in tests
  return { status: response.status, body: (await response.json()) as any };
}
