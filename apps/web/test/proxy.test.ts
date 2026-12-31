import { sealData, unsealData } from 'iron-session';
import { unstable_doesMiddlewareMatch } from 'next/experimental/testing/server';
import { NextRequest } from 'next/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionData } from '../src/server/session';

const refreshTokens = vi.fn();
vi.mock('../src/server/oidc', () => ({ refreshTokens }));
const nowSeconds = 1_000_000;
vi.mock('../src/server/clock', () => ({ systemClock: { now: () => new Date(nowSeconds * 1000) } }));

const { proxy, config } = await import('../src/proxy');
const { sessionOptions, SESSION_COOKIE } = await import('../src/server/session');

const password = () => String(sessionOptions().password);
const request = async (path: string, session?: SessionData) => {
  const req = new NextRequest(new URL(path, 'http://localhost:3000'));
  if (session) req.cookies.set(SESSION_COOKIE, await sealData(session, { password: password() }));
  return req;
};

/** What a client component's fetch sends to /api/graphql. */
const SAME_ORIGIN = { origin: 'http://localhost:3000', 'content-type': 'application/json' };

beforeEach(() => {
  refreshTokens.mockReset();
});

describe('REQ-WEB-002 proxy.ts route protection', () => {
  it('REQ-WEB-002 WP-810 AC4 an unauthenticated visit to /t/<slug>/ goes to the email-first sign-in with a return URL', async () => {
    const res = await proxy(await request('/t/acme/runs?x=1'));
    expect(res.status).toBe(307);
    expect(res.headers.get('location')).toBe(
      'http://localhost:3000/sign-in?returnTo=%2Ft%2Facme%2Fruns%3Fx%3D1',
    );
    // The sign-in page itself needs no session.
    const page = await proxy(await request('/sign-in?returnTo=%2F'));
    expect(page.headers.get('x-middleware-next')).toBe('1');
  });

  it('REQ-WEB-002 an unauthenticated GraphQL call gets 401, not a redirect', async () => {
    const req = await request('/api/graphql');
    for (const [name, value] of Object.entries(SAME_ORIGIN)) req.headers.set(name, value);
    const res = await proxy(req);
    expect(res.status).toBe(401);
  });

  it('REQ-WEB-002 a cookie that does not decrypt counts as signed out', async () => {
    const req = await request('/t/acme/');
    req.cookies.set(SESSION_COOKIE, 'garbage');
    expect((await proxy(req)).status).toBe(307);
  });

  it('REQ-WEB-002 a valid session passes through untouched', async () => {
    const res = await proxy(
      await request('/t/acme/', { accessToken: 'a1', expiresAt: nowSeconds + 3600 }),
    );
    expect(res.headers.get('x-middleware-next')).toBe('1');
    expect(res.headers.get('set-cookie')).toBeNull();
    expect(refreshTokens).not.toHaveBeenCalled();
  });

  it('REQ-WEB-002 a token near expiry is refreshed and the same request renders with the new token', async () => {
    refreshTokens.mockResolvedValue({ access_token: 'a2', expiresIn: () => 3600 });
    const res = await proxy(
      await request('/t/acme/', {
        accessToken: 'a1',
        refreshToken: 'r1',
        expiresAt: nowSeconds + 30,
      }),
    );
    expect(refreshTokens).toHaveBeenCalledWith('r1');
    const setCookie = res.cookies.get(SESSION_COOKIE);
    expect(setCookie?.httpOnly).toBe(true);
    const stored = await unsealData<SessionData>(setCookie?.value ?? '', { password: password() });
    expect(stored).toMatchObject({ accessToken: 'a2', refreshToken: 'r1' });
    // The rewritten request cookie is what server components read in this request.
    expect(res.headers.get('x-middleware-request-cookie')).toContain(setCookie?.value);
  });

  it('REQ-WEB-002 a failed refresh signs the user out', async () => {
    refreshTokens.mockImplementation(() => Promise.reject(new Error('invalid_grant')));
    const res = await proxy(
      await request('/t/acme/', { accessToken: 'a1', refreshToken: 'r1', expiresAt: nowSeconds }),
    );
    expect(res.status).toBe(307);
    expect(res.cookies.get(SESSION_COOKIE)?.value).toBe('');
  });

  it('REQ-WEB-002 login, callback and static assets are public', async () => {
    // The proxy runs on public paths too, for the security headers (R-06), but lets them through.
    for (const path of ['/auth/login?returnTo=%2F', '/auth/callback?code=c', '/auth/logout']) {
      const res = await proxy(await request(path));
      expect(res.headers.get('x-middleware-next'), path).toBe('1');
      expect(res.headers.get('set-cookie'), path).toBeNull();
    }
    expect(
      unstable_doesMiddlewareMatch({ config, url: 'http://localhost:3000/_next/static/a.js' }),
    ).toBe(false);
  });
});

describe('R-06 proxy.ts checks the GraphQL request before it touches the session', () => {
  const nearExpiry: SessionData = { accessToken: 'a1', refreshToken: 'r1', expiresAt: nowSeconds };
  const post = async (headers: Record<string, string>, session?: SessionData) => {
    const req = await request('/api/graphql', session);
    const sent = new NextRequest(req.url, {
      method: 'POST',
      headers: { ...Object.fromEntries(req.headers), ...headers },
      body: '{}',
    });
    return proxy(sent);
  };

  beforeEach(() => {
    refreshTokens.mockResolvedValue({ access_token: 'a2', expiresIn: () => 3600 });
  });

  it('R-06 a signed-out and a signed-in cross-site POST both get 403 without reading the session', async () => {
    for (const session of [undefined, nearExpiry]) {
      const origins: Record<string, string>[] = [{ origin: 'https://evil.example' }, {}];
      for (const origin of origins) {
        const res = await post({ 'content-type': 'application/json', ...origin }, session);
        expect(res.status).toBe(403);
        expect(await res.json()).toEqual({
          errors: [{ message: 'Cross-origin request refused', extensions: { code: 'FORBIDDEN' } }],
        });
        // No refresh, no cookie set or cleared, and the request goes no further.
        expect(res.headers.get('set-cookie')).toBeNull();
        expect(res.headers.get('x-middleware-next')).toBeNull();
        expect(res.headers.get('x-frame-options')).toBe('DENY');
      }
    }
    expect(refreshTokens).not.toHaveBeenCalled();
  });

  it('R-06 a same-origin POST that is not JSON gets 415 without reading the session', async () => {
    const res = await post(
      { origin: SAME_ORIGIN.origin, 'content-type': 'text/plain' },
      nearExpiry,
    );
    expect(res.status).toBe(415);
    expect(res.headers.get('set-cookie')).toBeNull();
    expect(refreshTokens).not.toHaveBeenCalled();
  });

  it('R-06 a same-origin JSON POST goes on to session protection and refresh as before', async () => {
    const res = await post(SAME_ORIGIN, nearExpiry);
    expect(res.headers.get('x-middleware-next')).toBe('1');
    expect(refreshTokens).toHaveBeenCalledWith('r1');
    expect(res.cookies.get(SESSION_COOKIE)?.value).toBeTruthy();
  });
});

describe('WP-603 Q-775 proxy.ts refuses requests that did not come through CloudFront', () => {
  const ORIGIN = 'console-origin-stand-in-0123456789abcdef';
  const arn = (name: string) =>
    `arn:aws:secretsmanager:us-east-1:111111111111:secret:spur/test/web/${name}`;
  const values: Record<string, string> = {
    [arn('session')]: 'session-secret-value-that-is-long-enough-0123456789',
    [arn('oidc-client')]: 'oidc-client-secret-value',
    [arn('origin')]: ORIGIN,
    [arn('console-marker')]: 'console-marker-stand-in-0123456789',
  };
  const primeAws = async () => {
    const { primeWebSecrets, resetWebSecretsForTests } = await import('../src/server/secrets');
    resetWebSecretsForTests();
    vi.stubEnv('SPUR_RUNTIME', 'aws');
    await primeWebSecrets(
      {
        SPUR_RUNTIME: 'aws',
        SPUR_WEB_SESSION_SECRET_ARN: arn('session'),
        SPUR_WEB_OIDC_CLIENT_SECRET_ARN: arn('oidc-client'),
        SPUR_WEB_ORIGIN_SECRET_ARN: arn('origin'),
        SPUR_WEB_CONSOLE_MARKER_ARN: arn('console-marker'),
        AWS_SESSION_TOKEN: 'token',
      },
      {
        fetch: (async (url: string) =>
          Response.json({
            SecretString: values[new URL(url).searchParams.get('secretId') ?? ''],
          })) as unknown as typeof fetch,
      },
    );
    return resetWebSecretsForTests;
  };

  it('WP-603 Q-775 under aws a request without the origin header, or with a wrong one, gets 403', async () => {
    const reset = await primeAws();
    try {
      expect((await proxy(await request('/t/acme/runs'))).status).toBe(403);
      const wrong = await request('/t/acme/runs');
      wrong.headers.set('x-spur-origin-secret', `${ORIGIN}x`);
      expect((await proxy(wrong)).status).toBe(403);
      const right = await request('/t/acme/runs');
      right.headers.set('x-spur-origin-secret', ORIGIN);
      const res = await proxy(right);
      expect(res.status).toBe(307);
      // The header goes no further than the check.
      expect(right.headers.get('x-spur-origin-secret')).toBeNull();
    } finally {
      vi.unstubAllEnvs();
      reset();
    }
  });

  it('WP-603 the console marker is added to API calls only when loaded (under aws)', async () => {
    const { consoleMarkerHeaders, resetWebSecretsForTests } = await import('../src/server/secrets');
    resetWebSecretsForTests();
    expect(consoleMarkerHeaders()).toEqual({});
    const reset = await primeAws();
    try {
      expect(consoleMarkerHeaders()).toEqual({
        'x-spur-console': 'console-marker-stand-in-0123456789',
      });
    } finally {
      vi.unstubAllEnvs();
      reset();
    }
  });
});

describe('WP-805 the invitation page', () => {
  const TOKEN = 'Tk3n_abcdefghijklmnopqrstuvwxyz0123456789-A';

  it('REQ-WEB-002 AC3 a signed-out visit to /invite/<token> goes to sign-in and comes back to it', async () => {
    const res = await proxy(await request(`/invite/${TOKEN}`));
    expect(res.status).toBe(307);
    const location = new URL(res.headers.get('location') ?? '');
    expect(location.origin).toBe('http://localhost:3000');
    expect(location.pathname).toBe('/sign-in');
    expect(location.searchParams.get('returnTo')).toBe(`/invite/${TOKEN}`);
  });

  it('REQ-WEB-002 AC3 a signed-in visit renders the page', async () => {
    const res = await proxy(
      await request(`/invite/${TOKEN}`, { accessToken: 'a1', expiresAt: nowSeconds + 3600 }),
    );
    expect(res.headers.get('x-middleware-next')).toBe('1');
  });

  it('REQ-SEC-014 AC5 the invitation page and the sign-in steps send Referrer-Policy: no-referrer', async () => {
    const signedIn = { accessToken: 'a1', expiresAt: nowSeconds + 3600 };
    const responses = [
      await proxy(await request(`/invite/${TOKEN}`)),
      await proxy(await request(`/invite/${TOKEN}`, signedIn)),
      await proxy(await request(`/sign-in?returnTo=%2Finvite%2F${TOKEN}`)),
      await proxy(await request(`/auth/login?returnTo=%2Finvite%2F${TOKEN}`)),
      await proxy(await request('/auth/callback?code=c')),
    ];
    for (const res of responses) expect(res.headers.get('referrer-policy')).toBe('no-referrer');
    // Other pages keep the default policy.
    const other = await proxy(await request('/t/acme/', signedIn));
    expect(other.headers.get('referrer-policy')).toBe('strict-origin-when-cross-origin');
  });
});
