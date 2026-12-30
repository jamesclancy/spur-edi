import { beforeEach, describe, expect, it, vi } from 'vitest';

// An in-memory cookie jar standing in for next/headers cookies().
const jar = new Map<string, { value: string; options?: Record<string, unknown> }>();
vi.mock('next/headers', () => ({
  cookies: async () => ({
    get: (name: string) => (jar.has(name) ? { name, value: jar.get(name)?.value } : undefined),
    set: (name: string, value: string, options?: Record<string, unknown>) =>
      jar.set(name, { value, options }),
  }),
}));
vi.mock('next/navigation', () => ({
  redirect: (to: string) => {
    throw new Error(`redirect:${to}`);
  },
}));

const grant = vi.fn();
const metadata = { end_session_endpoint: 'http://issuer.test/logout' as string | undefined };
vi.mock('openid-client', async (importOriginal) => {
  const real = await importOriginal<typeof import('openid-client')>();
  return {
    ...real,
    discovery: vi.fn(async () => ({ serverMetadata: () => metadata })),
    buildAuthorizationUrl: (_: unknown, params: Record<string, string>) =>
      new URL(`http://issuer.test/authorize?${new URLSearchParams(params)}`),
    buildEndSessionUrl: (_: unknown, params: Record<string, string>) =>
      new URL(`http://issuer.test/logout?${new URLSearchParams(params)}`),
    authorizationCodeGrant: (...args: unknown[]) => grant(...args),
    refreshTokenGrant: vi.fn(async () => ({ access_token: 'refreshed', expiresIn: () => 60 })),
  };
});

const login = await import('../src/app/auth/login/route');
const callback = await import('../src/app/auth/callback/route');
const logout = await import('../src/app/auth/logout/route');
const graphqlRoute = await import('../src/app/api/graphql/route');
const { serverQuery, getMe } = await import('../src/server/graphql');
const { refreshTokens } = await import('../src/server/oidc');
const { ShellMeQuery } = await import('../src/lib/me-query');

const fetchMock = vi.fn();
vi.stubGlobal('fetch', fetchMock);

/** What a client component's fetch sends: the console's own Origin and a JSON body. */
const SAME_ORIGIN = { origin: 'http://localhost:3000', 'content-type': 'application/json' };

async function signIn(returnTo = '/t/acme/runs') {
  const start = await login.GET(
    new Request(`http://localhost:3000/auth/login?returnTo=${encodeURIComponent(returnTo)}`),
  );
  const authorize = new URL(start.headers.get('location') ?? '');
  grant.mockResolvedValue({
    access_token: 'access-1',
    refresh_token: 'refresh-1',
    expiresIn: () => 3600,
  });
  const state = authorize.searchParams.get('state') ?? '';
  return {
    authorize,
    done: await callback.GET(
      new Request(`http://localhost:3000/auth/callback?code=c&state=${state}`),
    ),
  };
}

beforeEach(() => {
  jar.clear();
  grant.mockReset();
  fetchMock.mockReset();
  fetchMock.mockImplementation(async () =>
    Response.json({ data: { me: { user: { id: 'u' }, memberships: [] } } }),
  );
});

describe('REQ-WEB-002 OIDC sign-in route handlers', () => {
  it('REQ-WEB-002 login sends the user to the issuer with PKCE S256, state and nonce', async () => {
    const { authorize } = await signIn();
    expect(authorize.searchParams.get('code_challenge_method')).toBe('S256');
    expect(authorize.searchParams.get('code_challenge')).toMatch(/^[\w-]{43}$/);
    expect(authorize.searchParams.get('state')).toBeTruthy();
    expect(authorize.searchParams.get('nonce')).toBeTruthy();
    expect(authorize.searchParams.get('redirect_uri')).toBe('http://localhost:3000/auth/callback');
  });

  it('REQ-WEB-002 the callback checks state, nonce and verifier, then returns to the requested page', async () => {
    const { authorize, done } = await signIn();
    expect(done.headers.get('location')).toBe('http://localhost:3000/t/acme/runs');
    const checks = grant.mock.lastCall?.[2] as Record<string, unknown>;
    expect(checks.expectedState).toBe(authorize.searchParams.get('state'));
    expect(checks.expectedNonce).toBe(authorize.searchParams.get('nonce'));
    expect(checks.pkceCodeVerifier).toEqual(expect.any(String));
    expect(jar.get('spur_session')?.options).toMatchObject({ httpOnly: true, sameSite: 'lax' });
    expect(jar.get('spur_session')?.value).not.toContain('access-1');
  });

  it('REQ-WEB-002 WP-805 AC3 AC5 sign-in from an invitation returns to it; the issuer never sees the token', async () => {
    const token = 'Tk3n_abcdefghijklmnopqrstuvwxyz0123456789-A';
    const { authorize, done } = await signIn(`/invite/${token}`);
    expect(done.headers.get('location')).toBe(`http://localhost:3000/invite/${token}`);
    expect(authorize.href).not.toContain(token);
    // An absolute return URL never leaves the console.
    const away = await signIn('https://evil.example/invite/x');
    expect(away.done.headers.get('location')).toBe('http://localhost:3000/');
  });

  it('REQ-WEB-002 a callback without a sign-in in progress, or a failed exchange, is refused', async () => {
    expect(
      (await callback.GET(new Request('http://localhost:3000/auth/callback?code=c'))).status,
    ).toBe(400);
    await login.GET(new Request('http://localhost:3000/auth/login'));
    grant.mockRejectedValueOnce(new Error('state mismatch'));
    expect(
      (await callback.GET(new Request('http://localhost:3000/auth/callback?code=c'))).status,
    ).toBe(400);
  });

  it('REQ-WEB-002 logout clears the session and calls the end-session endpoint when there is one', async () => {
    await signIn();
    const res = await logout.POST();
    expect(res.status).toBe(303);
    expect(res.headers.get('location')).toMatch(
      /^http:\/\/issuer\.test\/logout\?client_id=spur-web/,
    );
    expect(jar.get('spur_session')?.value).toBe('');
    metadata.end_session_endpoint = undefined;
    expect((await logout.POST()).headers.get('location')).toBe('http://localhost:3000/');
  });

  it('REQ-WEB-002 refresh uses the refresh token grant', async () => {
    expect((await refreshTokens('r')).access_token).toBe('refreshed');
  });
});

describe('REQ-WEB-001 bearer token stays on the server', () => {
  it('REQ-WEB-001 server components send the bearer token and the tenant header', async () => {
    await signIn();
    await serverQuery(ShellMeQuery, undefined, { tenant: 'acme' });
    const [url, init] = fetchMock.mock.lastCall as [string, RequestInit];
    expect(url).toBe('http://127.0.0.1:4000/graphql');
    expect(init.headers).toMatchObject({
      authorization: 'Bearer access-1',
      'x-spur-tenant': 'acme',
    });
    expect((await getMe()).user.id).toBe('u');
  });

  it('REQ-WEB-001 a server component without a session redirects to sign-in', async () => {
    await expect(serverQuery(ShellMeQuery)).rejects.toThrow('redirect:/auth/login?returnTo=%2F');
  });

  it('REQ-WEB-001 the same-origin handler adds the bearer token and tenant for client components', async () => {
    await signIn();
    const body = JSON.stringify({
      operationName: 'ShellMe',
      documentId: 'sha256:abc',
      variables: {},
    });
    const res = await graphqlRoute.POST(
      new Request('http://localhost:3000/api/graphql', {
        method: 'POST',
        body,
        headers: { ...SAME_ORIGIN, 'x-spur-tenant': 'globex' },
      }),
    );
    expect(res.status).toBe(200);
    const [, init] = fetchMock.mock.lastCall as [string, RequestInit];
    expect(init.headers).toMatchObject({
      authorization: 'Bearer access-1',
      'x-spur-tenant': 'globex',
    });
    expect(JSON.parse(String(init.body))).toEqual(JSON.parse(body));
  });

  it('REQ-WEB-001 the same-origin handler refuses bad input and missing sessions', async () => {
    const post = (body: string, headers: Record<string, string> = {}) =>
      graphqlRoute.POST(
        new Request('http://localhost:3000/api/graphql', {
          method: 'POST',
          body,
          headers: { ...SAME_ORIGIN, ...headers },
        }),
      );
    expect((await post('{}')).status).toBe(401);
    await signIn();
    expect((await post('not json')).status).toBe(400);
    expect((await post('{"extra":1}')).status).toBe(400);
    expect((await post('{}', { 'x-spur-tenant': '../x' })).status).toBe(400);
  });

  it('REQ-WEB-001 the same-origin handler answers 502 in GraphQL shape when the API is down', async () => {
    await signIn();
    fetchMock.mockRejectedValueOnce(new TypeError('fetch failed'));
    const res = await graphqlRoute.POST(
      new Request('http://localhost:3000/api/graphql', {
        method: 'POST',
        body: '{}',
        headers: SAME_ORIGIN,
      }),
    );
    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({
      errors: [{ message: 'The Spur API could not be reached', extensions: { code: 'INTERNAL' } }],
    });
  });
});

describe('R-06 the same-origin GraphQL route checks Origin and Content-Type', () => {
  const body = JSON.stringify({
    operationName: 'ShellMe',
    documentId: 'sha256:abc',
    variables: {},
  });
  const post = (headers: Record<string, string>) =>
    graphqlRoute.POST(
      new Request('http://localhost:3000/api/graphql', { method: 'POST', body, headers }),
    );

  it('R-06 the GraphQL route refuses a foreign Origin with 403 and never calls the API', async () => {
    await signIn();
    fetchMock.mockClear();
    const res = await post({ ...SAME_ORIGIN, origin: 'https://evil.example' });
    expect(res.status).toBe(403);
    const answer = await res.json();
    expect(answer).toEqual({
      errors: [{ message: 'Cross-origin request refused', extensions: { code: 'FORBIDDEN' } }],
    });
    expect(JSON.stringify(answer)).not.toContain('evil');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('R-06 the GraphQL route refuses a request with no Origin with 403', async () => {
    await signIn();
    fetchMock.mockClear();
    expect((await post({ 'content-type': 'application/json' })).status).toBe(403);
    // Same host on another port or scheme is another origin.
    expect((await post({ ...SAME_ORIGIN, origin: 'http://localhost:3001' })).status).toBe(403);
    expect((await post({ ...SAME_ORIGIN, origin: 'https://localhost:3000' })).status).toBe(403);
    expect((await post({ ...SAME_ORIGIN, origin: 'null' })).status).toBe(403);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('R-06 the GraphQL route refuses a body that is not JSON with 415', async () => {
    await signIn();
    fetchMock.mockClear();
    for (const type of ['text/plain', 'application/x-www-form-urlencoded', 'multipart/form-data']) {
      const res = await post({ ...SAME_ORIGIN, 'content-type': type });
      expect(res.status, type).toBe(415);
      const answer = await res.json();
      expect(answer).toEqual({
        errors: [
          {
            message: 'Content-Type must be application/json',
            extensions: { code: 'BAD_USER_INPUT' },
          },
        ],
      });
    }
    expect((await post({ origin: SAME_ORIGIN.origin })).status).toBe(415);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('R-06 the checks come before the session, so a signed-out cross-site request learns nothing', async () => {
    const res = await post({ ...SAME_ORIGIN, origin: 'https://evil.example' });
    expect(res.status).toBe(403);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('R-06 REQ-WEB-001 a same-origin JSON POST works as before, charset allowed', async () => {
    await signIn();
    fetchMock.mockClear();
    const res = await post({ ...SAME_ORIGIN, 'content-type': 'Application/JSON; charset=utf-8' });
    expect(res.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
