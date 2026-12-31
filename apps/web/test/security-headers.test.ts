import { sealData } from 'iron-session';
import { unstable_doesMiddlewareMatch } from 'next/experimental/testing/server';
import { NextRequest } from 'next/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SessionData } from '../src/server/session';

vi.mock('../src/server/oidc', () => ({ refreshTokens: vi.fn() }));
const nowSeconds = 1_000_000;
vi.mock('../src/server/clock', () => ({ systemClock: { now: () => new Date(nowSeconds * 1000) } }));

/** Loads proxy.ts with a fresh webEnv() cache, so each test can choose APP_URL. */
async function loadProxy(appUrl: string) {
  vi.resetModules();
  vi.stubEnv('APP_URL', appUrl);
  const { proxy, config } = await import('../src/proxy');
  const { sessionOptions, SESSION_COOKIE } = await import('../src/server/session');
  const request = async (path: string, session?: SessionData) => {
    const req = new NextRequest(new URL(path, appUrl));
    if (session) {
      const password = String(sessionOptions().password);
      req.cookies.set(SESSION_COOKIE, await sealData(session, { password }));
    }
    return req;
  };
  return { proxy, config, request };
}

const signedIn: SessionData = { accessToken: 'a1', expiresAt: nowSeconds + 3600 };

function directives(csp: string | null): Map<string, string[]> {
  return new Map(
    (csp ?? '')
      .split(';')
      .map((d) => d.trim().split(/\s+/))
      .filter((d) => d[0])
      .map(([name, ...values]) => [String(name), values]),
  );
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('R-06 console security headers', () => {
  it('WP-603b REQ-WEB-002 form-action also allows the Cognito hosted domain, where sign-out redirects', async () => {
    vi.stubEnv('OIDC_HOSTED_DOMAIN', 'https://spur-test.auth.us-east-1.amazoncognito.com');
    const { proxy, request } = await loadProxy('http://localhost:3000');
    const res = await proxy(await request('/t/acme/', signedIn));
    const csp = directives(res.headers.get('content-security-policy'));
    expect(csp.get('form-action')).toEqual([
      "'self'",
      'https://spur-test.auth.us-east-1.amazoncognito.com',
    ]);
  });

  it('WP-810 AC4 only the sign-in page lets its form redirect to the identity provider', async () => {
    vi.stubEnv('OIDC_ISSUER', 'http://localhost:8080/spur-local');
    const { proxy, request } = await loadProxy('http://localhost:3000');
    const page = directives(
      (await proxy(await request('/sign-in?returnTo=%2F'))).headers.get('content-security-policy'),
    );
    expect(page.get('form-action')).toEqual(["'self'", 'http://localhost:8080']);
    const other = directives(
      (await proxy(await request('/t/acme/', signedIn))).headers.get('content-security-policy'),
    );
    expect(other.get('form-action')).toEqual(["'self'"]);
  });

  it('R-06 a page response carries the CSP, X-Frame-Options, nosniff and Referrer-Policy', async () => {
    const { proxy, request } = await loadProxy('http://localhost:3000');
    const res = await proxy(await request('/t/acme/', signedIn));
    const csp = directives(res.headers.get('content-security-policy'));
    expect(csp.get('frame-ancestors')).toEqual(["'none'"]);
    expect(csp.get('object-src')).toEqual(["'none'"]);
    expect(csp.get('base-uri')).toEqual(["'self'"]);
    expect(csp.get('form-action')).toEqual(["'self'"]);
    expect(csp.get('default-src')).toEqual(["'self'"]);
    // Outside production the local stack's S3 endpoint, where presigned uploads go.
    expect(csp.get('connect-src')).toEqual(["'self'", 'http://127.0.0.1:7070']);
    expect(res.headers.get('x-frame-options')).toBe('DENY');
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(res.headers.get('referrer-policy')).toBe('strict-origin-when-cross-origin');
  });

  it('R-06 route handler responses carry the headers, signed in, signed out and public', async () => {
    const { proxy, request } = await loadProxy('http://localhost:3000');
    const DEFAULT = 'strict-origin-when-cross-origin';
    // WP-805 AC5: the sign-in steps, whose URL may carry an invitation token, send no referrer.
    for (const [res, policy] of [
      [await proxy(await request('/api/graphql', signedIn)), DEFAULT],
      [await proxy(await request('/api/graphql')), DEFAULT],
      [await proxy(await request('/auth/login?returnTo=%2F')), 'no-referrer'],
      [await proxy(await request('/auth/callback?code=x')), 'no-referrer'],
      [await proxy(await request('/t/acme/admin/bundles/b1/download', signedIn)), DEFAULT],
      [await proxy(await request('/t/acme/runs')), DEFAULT],
    ] as const) {
      expect(directives(res.headers.get('content-security-policy')).get('frame-ancestors')).toEqual(
        ["'none'"],
      );
      expect(res.headers.get('x-frame-options')).toBe('DENY');
      expect(res.headers.get('x-content-type-options')).toBe('nosniff');
      expect(res.headers.get('referrer-policy')).toBe(policy);
    }
  });

  it('R-06 the proxy runs for every page and route handler, not only signed-in ones', async () => {
    const { config } = await loadProxy('http://localhost:3000');
    const matches = (path: string) =>
      unstable_doesMiddlewareMatch({ config, url: `http://localhost:3000${path}` });
    for (const path of ['/', '/t/acme/', '/api/graphql', '/auth/login', '/auth/logout', '/x']) {
      expect(matches(path), path).toBe(true);
    }
    // Hashed static assets carry no session and need no policy of their own.
    expect(matches('/_next/static/chunks/main.js')).toBe(false);
  });

  it('R-06 scripts are allowed by a per-request nonce, which the proxy hands to the render', async () => {
    const { proxy, request } = await loadProxy('http://localhost:3000');
    const first = await proxy(await request('/t/acme/', signedIn));
    const second = await proxy(await request('/t/acme/', signedIn));
    const scripts = directives(first.headers.get('content-security-policy')).get('script-src');
    const nonce = scripts?.find((s) => s.startsWith("'nonce-"));
    expect(nonce).toMatch(/^'nonce-[A-Za-z0-9+/]{22,}={0,2}'$/);
    expect(scripts).toContain("'self'");
    expect(scripts).not.toContain("'unsafe-inline'");
    expect(second.headers.get('content-security-policy')).not.toContain(nonce);
    // Next.js reads the request's CSP header to put the nonce on its own scripts.
    expect(first.headers.get('x-middleware-request-content-security-policy')).toBe(
      first.headers.get('content-security-policy'),
    );
    expect(first.headers.get('x-middleware-request-x-nonce')).toBe(nonce?.slice(7, -1));
  });

  it('Q-481 REQ-WEB-002 the console CSP allows no eval and no inline script on any response', async () => {
    for (const appUrl of ['http://localhost:3000', 'https://console.example']) {
      const { proxy, request } = await loadProxy(appUrl);
      for (const res of [
        await proxy(await request('/t/acme/', signedIn)),
        await proxy(await request('/t/acme/config/grammars/g1', signedIn)),
        await proxy(await request('/t/acme/config/mappings/m1', signedIn)),
        await proxy(await request('/t/acme/runs')),
        await proxy(await request('/auth/login')),
        await proxy(await request('/api/graphql', signedIn)),
      ]) {
        const csp = res.headers.get('content-security-policy') ?? '';
        const scripts = directives(csp).get('script-src');
        expect(scripts, appUrl).toContain("'self'");
        expect(csp, appUrl).not.toContain("'unsafe-eval'");
        expect(csp, appUrl).not.toContain("'wasm-unsafe-eval'");
        expect(scripts, appUrl).not.toContain("'unsafe-inline'");
      }
    }
  });

  it('R-06 a signed-out page visit still redirects, with the headers', async () => {
    const { proxy, request } = await loadProxy('http://localhost:3000');
    const res = await proxy(await request('/t/acme/runs'));
    expect(res.status).toBe(307);
    expect(res.headers.get('x-frame-options')).toBe('DENY');
  });
});

describe('R-06 REQ-SEC-004 HSTS outside localhost', () => {
  it('R-06 REQ-SEC-004 with APP_URL=https://console.example responses carry HSTS', async () => {
    const { proxy, request } = await loadProxy('https://console.example');
    for (const res of [
      await proxy(await request('/t/acme/', signedIn)),
      await proxy(await request('/auth/login')),
      await proxy(await request('/api/graphql')),
    ]) {
      expect(res.headers.get('strict-transport-security')).toBe(
        'max-age=31536000; includeSubDomains',
      );
    }
  });

  it('R-06 REQ-SEC-004 with a localhost APP_URL responses never carry HSTS', async () => {
    for (const appUrl of ['http://localhost:3000', 'http://127.0.0.1:3000', 'http://[::1]:3000']) {
      const { proxy, request } = await loadProxy(appUrl);
      const res = await proxy(await request('/t/acme/', signedIn));
      expect(res.headers.get('strict-transport-security'), appUrl).toBeNull();
      expect(res.headers.get('x-frame-options')).toBe('DENY');
    }
  });
});

describe('R-06 SPEC-Q-480 connections go to the console and the payload store only', () => {
  const connect = async (env: Record<string, string>) => {
    for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
    const { proxy, request } = await loadProxy('https://console.example');
    const res = await proxy(await request('/auth/login'));
    return directives(res.headers.get('content-security-policy')).get('connect-src');
  };

  it('R-06 SPEC-Q-480 configured storage origins are added to connect-src', async () => {
    expect(
      await connect({
        NODE_ENV: 'production',
        SESSION_SECRET: 'x'.repeat(32),
        SPUR_STORAGE_ORIGINS:
          'https://payloads.s3.eu-west-1.amazonaws.com, https://*.example:8443,HTTPS://B.Example',
      }),
    ).toEqual([
      "'self'",
      'https://payloads.s3.eu-west-1.amazonaws.com',
      'https://*.example:8443',
      'https://b.example',
    ]);
  });

  it('R-06 SPEC-Q-480 production without SPUR_STORAGE_ORIGINS connects to the console only', async () => {
    expect(await connect({ NODE_ENV: 'production', SESSION_SECRET: 'x'.repeat(32) })).toEqual([
      "'self'",
    ]);
  });

  it('R-06 SPEC-Q-480 a dev run follows a moved local S3 endpoint', async () => {
    expect(await connect({ SPUR_S3_ENDPOINT: 'http://127.0.0.1:41234' })).toEqual([
      "'self'",
      'http://127.0.0.1:41234',
    ]);
  });

  it('R-06 SPEC-Q-480 a storage entry that is not an origin is refused without echoing it', async () => {
    const { parseWebEnv } = await import('../src/server/env');
    for (const bad of [
      'not a url',
      'javascript:alert(1)',
      'https://a.example;worker-src',
      "https://a.example'x'",
      "https://a.example 'unsafe-inline'",
      "https://a.example,'unsafe-inline'",
      'https://a.example/path',
      'https://a.example/',
      'https://a.example?x=1',
      'https://a.example#x',
      'https://user:pw@a.example',
      'https://a.*.example',
      'http://payloads.example.com',
      'ftp://a.example',
      'https://a.example:99999x',
    ]) {
      const error = (() => {
        try {
          parseWebEnv({ SPUR_STORAGE_ORIGINS: bad });
        } catch (e) {
          return String(e instanceof Error ? e.message : e);
        }
        return null;
      })();
      expect(error, bad).not.toBeNull();
      expect(error, bad).toContain('Each entry must be an origin');
      expect(error, bad).not.toContain(bad);
    }
  });

  it('R-06 SPEC-Q-480 http is allowed for loopback and compose names only', async () => {
    const { parseWebEnv } = await import('../src/server/env');
    const origins = (value: string) =>
      parseWebEnv({ SPUR_STORAGE_ORIGINS: value, NODE_ENV: 'test' }).storageOrigins;
    expect(
      origins('http://127.0.0.1:7070, http://localhost:9000, http://[::1]:1, http://s3:7070'),
    ).toEqual([
      'http://127.0.0.1:7070',
      'http://localhost:9000',
      'http://[::1]:1',
      'http://s3:7070',
    ]);
  });
});
