import { beforeEach, describe, expect, it, vi } from 'vitest';

// WP-603b (spec owner decision 2026-12-26): with Cognito, whose discovery publishes no
// end_session_endpoint, sign-out also ends the hosted-login session and revokes the refresh token.

const HOSTED = 'https://spur-test.auth.us-east-1.amazoncognito.com';
process.env.OIDC_HOSTED_DOMAIN = HOSTED;
process.env.OIDC_CLIENT_SECRET = 'client-secret-for-tests';

const jar = new Map<string, { value: string; options?: Record<string, unknown> }>();
vi.mock('next/headers', () => ({
  cookies: async () => ({
    get: (name: string) => (jar.has(name) ? { name, value: jar.get(name)?.value } : undefined),
    set: (name: string, value: string, options?: Record<string, unknown>) =>
      jar.set(name, { value, options }),
  }),
}));

const grant = vi.fn();
vi.mock('openid-client', async (importOriginal) => {
  const real = await importOriginal<typeof import('openid-client')>();
  return {
    ...real,
    // Cognito's shape: no end_session_endpoint, no revocation_endpoint.
    discovery: vi.fn(async () => ({ serverMetadata: () => ({}) })),
    buildAuthorizationUrl: (_: unknown, params: Record<string, string>) =>
      new URL(`https://issuer.test/authorize?${new URLSearchParams(params)}`),
    authorizationCodeGrant: (...args: unknown[]) => grant(...args),
  };
});

const login = await import('../src/app/auth/login/route');
const callback = await import('../src/app/auth/callback/route');
const logout = await import('../src/app/auth/logout/route');
const { parseWebEnv } = await import('../src/server/env');

const fetchMock = vi.fn();
vi.stubGlobal('fetch', fetchMock);

async function signIn() {
  const start = await login.GET(new Request('http://localhost:3000/auth/login'));
  const state = new URL(start.headers.get('location') ?? '').searchParams.get('state') ?? '';
  grant.mockResolvedValue({
    access_token: 'access-1',
    refresh_token: 'refresh-1',
    expiresIn: () => 3600,
  });
  await callback.GET(new Request(`http://localhost:3000/auth/callback?code=c&state=${state}`));
}

beforeEach(() => {
  jar.clear();
  fetchMock.mockReset();
  fetchMock.mockResolvedValue(new Response(null, { status: 200 }));
});

describe('WP-603b REQ-WEB-002 sign-out at the Cognito hosted domain', () => {
  it('WP-603b REQ-WEB-002 logout clears the session and redirects to the hosted /logout with exactly client_id and logout_uri', async () => {
    await signIn();
    const res = await logout.POST();
    expect(res.status).toBe(303);
    const location = new URL(res.headers.get('location') ?? '');
    expect(`${location.origin}${location.pathname}`).toBe(`${HOSTED}/logout`);
    expect([...location.searchParams.entries()]).toEqual([
      ['client_id', 'spur-web'],
      // Exactly the logout URL registered on the app client: the console's root.
      ['logout_uri', 'http://localhost:3000/'],
    ]);
    expect(jar.get('spur_session')?.value).toBe('');
  });

  it('WP-603b REQ-WEB-002 logout revokes the refresh token at the hosted domain', async () => {
    await signIn();
    fetchMock.mockClear();
    await logout.POST();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.lastCall as [string, RequestInit];
    expect(url).toBe(`${HOSTED}/oauth2/revoke`);
    expect(init.method).toBe('POST');
    const basic = Buffer.from('spur-web:client-secret-for-tests').toString('base64');
    expect(init.headers).toMatchObject({ authorization: `Basic ${basic}` });
    expect(String(init.body)).toBe('token=refresh-1');
  });

  it('WP-603b REQ-WEB-002 a failed revocation still signs out', async () => {
    await signIn();
    fetchMock.mockRejectedValue(new Error('unreachable'));
    const res = await logout.POST();
    expect(res.headers.get('location')).toMatch(/\/logout\?client_id=spur-web/);
    expect(jar.get('spur_session')?.value).toBe('');
  });

  it('WP-603b OIDC_HOSTED_DOMAIN must be an https origin without a path', () => {
    expect(parseWebEnv({ OIDC_HOSTED_DOMAIN: HOSTED }).OIDC_HOSTED_DOMAIN).toBe(HOSTED);
    for (const bad of [`${HOSTED}/logout`, 'http://auth.example.com', 'not a url']) {
      expect(() => parseWebEnv({ OIDC_HOSTED_DOMAIN: bad })).toThrow();
    }
  });
});
