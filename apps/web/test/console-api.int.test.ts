import { randomBytes, randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { type Api, buildApi } from '@spur/api/wiring';
import {
  createDbClient,
  type DbClient,
  generateApiKeyFor,
  hashApiKey,
  migrateUp,
  SEED_IDS,
  seed,
  withTenant,
} from '@spur/db';
import { apiKey } from '@spur/db/schema';
import { afterAll, beforeAll, describe, expect, inject, it, vi } from 'vitest';

// The console end to end against the real API in production mode (REQ-API-006, Q-581): the API
// is built from the environment by `buildApi`, as `pnpm dev:api` builds it, and loads the manifest
// the web codegen writes, exactly as `SPUR_PERSISTED_DOCUMENTS` names it. The browser's request goes
// through the same-origin route handler with the id `requestBody` puts in it. Nothing here is a
// hand-written fixture, so a drift between the id format codegen emits and the one the API accepts
// fails this test.
//
// Q-932 (decided): the API starts through `@spur/api/wiring`, so it needs PostgreSQL. The console's
// access token is an API key of the seeded admin rather than an OIDC access token: the API's OIDC
// verification is covered in apps/api.

const env = inject('env');
const KEY = { id: randomUUID(), tenantId: SEED_IDS.tenants.acme };
const RAW_KEY = generateApiKeyFor(KEY.id);

const jar = new Map<string, string>();
vi.mock('next/headers', () => ({
  cookies: async () => ({
    get: (name: string) => (jar.has(name) ? { name, value: jar.get(name) } : undefined),
    set: (name: string, value: string) => jar.set(name, value),
  }),
}));
vi.mock('openid-client', async (importOriginal) => {
  const real = await importOriginal<typeof import('openid-client')>();
  return {
    ...real,
    discovery: vi.fn(async () => ({ serverMetadata: () => ({}) })),
    buildAuthorizationUrl: (_: unknown, params: Record<string, string>) =>
      new URL(`http://issuer.test/authorize?${new URLSearchParams(params)}`),
    authorizationCodeGrant: async () => ({
      access_token: RAW_KEY,
      refresh_token: 'refresh',
      expiresIn: () => 3600,
    }),
  };
});

/** Written by `pnpm --filter @spur/web codegen`, which turbo runs before test and build. */
const WEB_MANIFEST = fileURLToPath(new URL('../src/gql/persisted-documents.json', import.meta.url));

let owner: DbClient | undefined;
let api: Api | undefined;
let server: Server | undefined;
const bearers: (string | null)[] = [];

beforeAll(async () => {
  const database = `spur_web_${randomBytes(6).toString('hex')}`;
  const base = { host: env.pg.host, port: env.pg.port };
  const admin = createDbClient({
    ...base,
    database: 'postgres',
    user: 'postgres',
    password: env.pg.superuserPassword,
  });
  await admin.pool.query(`CREATE DATABASE ${database} OWNER spur_owner`);
  await admin.close();
  owner = createDbClient({ ...base, database, user: 'spur_owner', password: env.pg.ownerPassword });
  const migrator = await owner.pool.connect();
  await migrateUp(migrator);
  migrator.release();
  await seed(owner.db);
  await withTenant(owner.db, KEY.tenantId, (tx) =>
    tx.insert(apiKey).values({
      id: KEY.id,
      tenantId: KEY.tenantId,
      name: 'console',
      keyHash: hashApiKey(RAW_KEY),
      scopes: ['admin'],
      createdBy: SEED_IDS.users.admin,
    }),
  );
  const app = `postgres://spur_app:${encodeURIComponent(env.pg.appPassword)}@${base.host}:${base.port}/${database}`;
  const built = buildApi(
    {
      SPUR_ENV: 'production',
      SPUR_RUNTIME: 'memory',
      SPUR_DATABASE_URL: app,
      SPUR_PERSISTED_DOCUMENTS: WEB_MANIFEST,
    },
    { info: () => {}, warn: () => {}, error: () => {} },
  );
  api = built;
  const http = createServer((req, res) => {
    bearers.push(req.headers.authorization ?? null);
    built.yoga(req, res);
  });
  await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve));
  server = http;
  process.env.SPUR_API_URL = `http://127.0.0.1:${(http.address() as AddressInfo).port}/graphql`;
});

afterAll(async () => {
  const http = server;
  if (http) await new Promise((resolve) => http.close(resolve));
  await api?.close();
  await owner?.close();
});

describe('REQ-API-006 Q-581 the built console talks to the production API', () => {
  it('REQ-API-006 Q-581 a console query sent by its persisted id runs on an API loaded with the web manifest', async () => {
    const { requestBody } = await import('../src/lib/graphql');
    const { ShellMeQuery } = await import('../src/lib/me-query');
    const login = await import('../src/app/auth/login/route');
    const callback = await import('../src/app/auth/callback/route');
    const graphqlRoute = await import('../src/app/api/graphql/route');

    const start = await login.GET(new Request('http://localhost:3000/auth/login'));
    const state = new URL(start.headers.get('location') ?? '').searchParams.get('state');
    await callback.GET(new Request(`http://localhost:3000/auth/callback?code=c&state=${state}`));

    const body = requestBody(ShellMeQuery, undefined, true);
    expect(body).not.toHaveProperty('query');
    const res = await graphqlRoute.POST(
      new Request('http://localhost:3000/api/graphql', {
        method: 'POST',
        headers: { origin: 'http://localhost:3000', 'content-type': 'application/json' },
        body: JSON.stringify(body),
      }),
    );
    const answer = (await res.json()) as {
      data?: { me: { user: { id: string } } };
      errors?: { message: string }[];
    };
    expect(answer.errors).toBeUndefined();
    expect(res.status).toBe(200);
    expect(answer.data?.me.user.id).toBe(SEED_IDS.users.admin);
    expect(bearers.at(-1)).toBe(`Bearer ${RAW_KEY}`);
  });

  it('WP-810 AC4 REQ-API-006 the sign-in lookup runs by its persisted id without credentials', async () => {
    const { signInOptionsFor } = await import('../src/server/sign-in');
    const sent = bearers.length;
    // No provider is set up, so null; a refusal would also be null, so the request is checked.
    const answers: unknown[] = [];
    const real = globalThis.fetch;
    const spy = vi.fn(async (...args: Parameters<typeof fetch>) => {
      const res = await real(...args);
      answers.push(await res.clone().json());
      return res;
    });
    vi.stubGlobal('fetch', spy);
    try {
      expect(await signInOptionsFor('ann@acme.example', true)).toBeNull();
    } finally {
      vi.stubGlobal('fetch', real);
    }
    expect(answers).toEqual([{ data: { signInOptions: null } }]);
    expect(bearers.slice(sent)).toEqual([null]);
  });
});
