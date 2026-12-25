import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import type { Session } from '@spur/api/src/auth.ts';
import { loadPersistedDocuments } from '@spur/api/src/persisted-documents.ts';
import { createApiServer } from '@spur/api/src/server.ts';
import { createMockSources, createMockWorld, fixedClock, STUB_PRINCIPAL } from '@spur/graphql';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

// The console end to end against the real API in production mode (REQ-API-006, Q-581): the API
// loads the manifest the web codegen writes, exactly as `SPUR_PERSISTED_DOCUMENTS` names it, and
// the browser's request goes through the same-origin route handler with the id `requestBody`
// puts in it. Nothing here is a hand-written fixture, so a drift between the id format codegen
// emits and the one the API accepts fails this test.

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
      access_token: 'console-token',
      refresh_token: 'refresh',
      expiresIn: () => 3600,
    }),
  };
});

/** Written by `pnpm --filter @spur/web codegen`, which turbo runs before test and build. */
const WEB_MANIFEST = fileURLToPath(new URL('../src/gql/persisted-documents.json', import.meta.url));

let api: Server | undefined;
const bearers: (string | null)[] = [];

beforeAll(async () => {
  const world = createMockWorld();
  const clock = fixedClock();
  const yoga = createApiServer({
    production: true,
    persistedDocuments: loadPersistedDocuments([WEB_MANIFEST]),
    authenticator: {
      authenticate: async (headers): Promise<Session> => {
        bearers.push(headers.get('authorization'));
        return {
          principal: { ...STUB_PRINCIPAL },
          identity: createMockSources(world, STUB_PRINCIPAL.tenantId, clock).identity,
        };
      },
    },
    clock,
    world,
    logger: { info: () => {}, warn: () => {}, error: () => {} },
    blobs: {
      presignPut: async () => {
        throw new Error('not used');
      },
    },
    ready: async () => true,
  });
  const server = createServer(yoga);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  api = server;
  process.env.SPUR_API_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}/graphql`;
});

afterAll(async () => {
  const server = api;
  if (server) await new Promise((resolve) => server.close(resolve));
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
    expect(answer.data?.me.user.id).toBe(STUB_PRINCIPAL.userId);
    expect(bearers.at(-1)).toBe('Bearer console-token');
  });
});
