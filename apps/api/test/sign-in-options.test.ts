import { createMemoryTrackingStore, TestClock } from '@spur/adapters-local';
import { FIXTURE_IDS, identityProviderName } from '@spur/graphql';
import { describe, expect, it } from 'vitest';
import {
  createRateLimiter,
  NO_TENANT,
  RATE_LIMIT_NAMESPACE,
  rateLimitWindow,
} from '../src/rate-limit.ts';
import { isPublicOperation } from '../src/server.ts';
import { captureLogger, gql, sign, testServer } from './fakes.ts';

// WP-809 AC4 (CR-091): the one field a request without credentials may run, and its limit.

const OPTIONS = 'query ($email: String!) { signInOptions(email: $email) }';
const codes = (body: { errors?: { extensions: { code: string } }[] }) =>
  body.errors?.map((e) => e.extensions.code);

describe('WP-809 AC4 signInOptions without authentication', () => {
  it('WP-809 AC4 REQ-SEC-016 answers without credentials: a name or null, the same shape', async () => {
    const { yoga } = testServer();
    const known = await gql(yoga, OPTIONS, {}, { email: 'ann@acme.example' });
    expect(known).toEqual({
      status: 200,
      body: { data: { signInOptions: identityProviderName(FIXTURE_IDS.tenant[0] as string) } },
    });
    for (const email of ['ann@unknown.example', 'not an email', '']) {
      expect(await gql(yoga, OPTIONS, {}, { email })).toEqual({
        status: 200,
        body: { data: { signInOptions: null } },
      });
    }
  });

  it('WP-809 AC4 every input costs one lookup, whatever it is', async () => {
    const asked: string[] = [];
    const { yoga } = testServer({
      sources: () => ({
        identityProviders: {
          signInOptions: async (domain: string) => {
            asked.push(domain);
            return null;
          },
        } as never,
      }),
    });
    for (const email of ['a@b.example', 'junk', '@', `a@${'x'.repeat(400)}.example`]) {
      await gql(yoga, OPTIONS, {}, { email });
    }
    expect(asked).toEqual(['b.example', '', '', '']);
  });

  it.each([
    ['another field beside it', '{ signInOptions(email: "a@b.example") me { user { id } } }'],
    ['a mutation', 'mutation { removeTenantIdentityProvider { errors { code } } }'],
    ['a fragment at the root', '{ ...F } fragment F on Query { signInOptions(email: "a@b.c") }'],
    ['me alone', '{ me { user { id } } }'],
  ])('WP-809 AC5 without credentials, %s is UNAUTHENTICATED', async (_, query) => {
    const { yoga } = testServer();
    const { status, body } = await gql(yoga, query);
    expect(codes(body)).toEqual(['UNAUTHENTICATED']);
    expect(status).toBe(401);
  });

  it('WP-809 AC5 a bad token is still refused, even for signInOptions', async () => {
    const { yoga } = testServer();
    const { body } = await gql(
      yoga,
      OPTIONS,
      { authorization: 'Bearer abc.def.ghi' },
      { email: 'a@b.c' },
    );
    expect(codes(body)).toEqual(['UNAUTHENTICATED']);
  });

  it('WP-809 AC4 a signed-in user may ask too', async () => {
    const { yoga } = testServer();
    const token = await sign();
    const { body } = await gql(
      yoga,
      OPTIONS,
      { authorization: `Bearer ${token}` },
      { email: 'a@b.example' },
    );
    expect(body).toEqual({ data: { signInOptions: null } });
  });

  it('WP-809 AC4 isPublicOperation picks the operation by name and refuses what does not parse', () => {
    const two = 'query A { signInOptions(email: "x") } query B { me { user { id } } }';
    expect(isPublicOperation(two, 'A')).toBe(true);
    expect(isPublicOperation(two, 'B')).toBe(false);
    expect(isPublicOperation(two, null)).toBe(false);
    expect(isPublicOperation('{ __typename signInOptions(email: "x") }', undefined)).toBe(true);
    expect(isPublicOperation('{ signInOptions(', undefined)).toBe(false);
    expect(isPublicOperation(undefined, undefined)).toBe(false);
    expect(isPublicOperation(`{ ${'__typename '.repeat(300)} }`, undefined)).toBe(false);
  });
});

describe('WP-809 AC4 REQ-API-014 the anonymous rate limit', () => {
  it('WP-809 AC4 anonymous requests share one window and are refused over its limit', async () => {
    const clock = new TestClock('2026-12-30T09:00:00.000Z');
    const tracking = createMemoryTrackingStore({ clock });
    const rateLimiter = createRateLimiter({
      tracking,
      clock,
      limits: { graphqlPerMinute: 600, syncPerMinute: 60 },
      logger: captureLogger(),
      metrics: () => {},
      anonymousPerMinute: 2,
      timeoutMs: 60_000,
    });
    const { yoga } = testServer({ rateLimiter });
    const answers = [];
    for (let i = 0; i < 3; i += 1) {
      answers.push(await gql(yoga, OPTIONS, {}, { email: `a${i}@b.example` }));
    }
    expect(answers.map((a) => a.status)).toEqual([200, 200, 429]);
    expect(codes(answers[2]?.body)).toEqual(['RATE_LIMITED']);
    const window = rateLimitWindow(
      { kind: 'anonymous', userId: '', tenantId: null, role: null },
      'graphql',
      clock.now(),
    );
    expect(window).toMatchObject({ tenantId: NO_TENANT, principalKind: 'anonymous' });
    expect(window.key).toBe('anonymous:all:202612300900');
    expect((await tracking.getState(NO_TENANT, RATE_LIMIT_NAMESPACE, window.key))?.value).toBe(2);
  });
});
