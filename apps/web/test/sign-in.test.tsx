// @vitest-environment happy-dom

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { cleanup, render, screen } from '@testing-library/react';
import { parse } from 'graphql';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LoginTransaction } from '../src/server/session';

// WP-810 AC4 (REQ-SEC-016, REQ-WEB-002): sign-in asks for the email first, asks the API which
// provider to offer, and sends the user to it with the provider hint, or to the platform sign-in.

const jar = new Map<string, { value: string }>();
vi.mock('next/headers', () => ({
  cookies: async () => ({
    get: (name: string) => (jar.has(name) ? { name, value: jar.get(name)?.value } : undefined),
    set: (name: string, value: string) => jar.set(name, { value }),
  }),
}));
vi.mock('openid-client', async (importOriginal) => {
  const real = await importOriginal<typeof import('openid-client')>();
  return {
    ...real,
    discovery: vi.fn(async () => ({ serverMetadata: () => ({}) })),
    buildAuthorizationUrl: (_: unknown, params: Record<string, string>) =>
      new URL(`http://issuer.test/authorize?${new URLSearchParams(params)}`),
    authorizationCodeGrant: async () => ({ access_token: 'a', expiresIn: () => 3600 }),
  };
});

const fetchMock = vi.fn();
vi.stubGlobal('fetch', fetchMock);

const login = await import('../src/app/auth/login/route');
const callback = await import('../src/app/auth/callback/route');
const { LOGIN_COOKIE, loginOptions } = await import('../src/server/session');
const { sealData, unsealData } = await import('iron-session');
const SignInPage = (await import('../src/app/sign-in/page')).default;
const { SignInOptionsQuery } = await import('../src/lib/sign-in');
const { signInOptionsFor } = await import('../src/server/sign-in');

const TENANT_IDP = 'spur-aaaaaaaaaaaaaaaaaaaaaaaaab';

/** Posts the email form as the browser does. */
async function submit(email: string, returnTo = '/t/acme/runs') {
  const res = await login.POST(
    new Request('http://localhost:3000/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ email, returnTo }),
    }),
  );
  return { res, authorize: new URL(res.headers.get('location') ?? '') };
}

beforeEach(() => {
  jar.clear();
  fetchMock.mockReset();
});
afterEach(cleanup);

describe('WP-810 AC4 REQ-SEC-016 email-first sign-in', () => {
  it('WP-810 AC4 an email of a verified, enabled domain goes to its provider with the hint', async () => {
    fetchMock.mockResolvedValue(Response.json({ data: { signInOptions: TENANT_IDP } }));
    const { res, authorize } = await submit('Ann@Acme.example');
    expect(res.status).toBe(303);
    expect(authorize.origin + authorize.pathname).toBe('http://issuer.test/authorize');
    expect(authorize.searchParams.get('identity_provider')).toBe(TENANT_IDP);
    expect(authorize.searchParams.get('code_challenge_method')).toBe('S256');
    // The lookup is sent without credentials, with the email only.
    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(new Headers(init.headers).get('authorization')).toBeNull();
    expect(JSON.parse(String(init.body)).variables).toEqual({ email: 'Ann@Acme.example' });
  });

  it.each([
    ['no provider for it', async () => Response.json({ data: { signInOptions: null } })],
    [
      'the API rate limits',
      async () =>
        Response.json(
          { errors: [{ message: 'slow down', extensions: { code: 'RATE_LIMITED' } }] },
          { status: 429 },
        ),
    ],
    ['the API is down', async () => Promise.reject(new TypeError('fetch failed'))],
    [
      'a name that is not a tenant provider',
      async () => Response.json({ data: { signInOptions: 'x y' } }),
    ],
  ])('WP-810 AC4 every other email goes to the platform sign-in (%s)', async (_, answer) => {
    fetchMock.mockImplementation(answer);
    const { res, authorize } = await submit('ann@elsewhere.example');
    expect(res.status).toBe(303);
    expect(authorize.origin + authorize.pathname).toBe('http://issuer.test/authorize');
    expect(authorize.searchParams.has('identity_provider')).toBe(false);
  });

  it('WP-810 AC4 the answer has the same shape either way and says nothing about domains', async () => {
    fetchMock.mockResolvedValueOnce(Response.json({ data: { signInOptions: TENANT_IDP } }));
    const matched = await submit('ann@acme.example');
    fetchMock.mockResolvedValueOnce(Response.json({ data: { signInOptions: null } }));
    const other = await submit('ann@elsewhere.example');
    expect([matched.res.status, other.res.status]).toEqual([303, 303]);
    expect(await matched.res.text()).toBe(await other.res.text());
    const keys = (u: URL) => [...u.searchParams.keys()].filter((k) => k !== 'identity_provider');
    expect(keys(matched.authorize)).toEqual(keys(other.authorize));
  });

  it('WP-810 AC4 an empty or oversized email never reaches the API; returnTo stays same-origin', async () => {
    for (const email of ['', `${'a'.repeat(330)}@x.example`]) {
      const { authorize } = await submit(email, '//evil.example/x');
      expect(authorize.searchParams.has('identity_provider')).toBe(false);
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  const HOSTILE = [
    '//evil.example/x',
    'https://evil.example/x',
    '/\\evil.example/x',
    'javascript:alert(1)',
    '/%2F%2Fevil.example',
  ];

  it.each(HOSTILE)(
    'WP-805 AC3 WP-810 the email step stores only a same-origin returnTo (%s)',
    async (hostile) => {
      fetchMock.mockResolvedValue(Response.json({ data: { signInOptions: null } }));
      await submit('ann@elsewhere.example', hostile);
      const sealed = jar.get(LOGIN_COOKIE)?.value ?? '';
      const { password } = loginOptions();
      const stored = await unsealData<LoginTransaction>(sealed, { password: String(password) });
      expect(stored.returnTo).toBe('/');
      // A same-origin path is kept as given.
      await submit('ann@elsewhere.example', '/t/acme/runs?x=1');
      const kept = await unsealData<LoginTransaction>(jar.get(LOGIN_COOKIE)?.value ?? '', {
        password: String(password),
      });
      expect(kept.returnTo).toBe('/t/acme/runs?x=1');
    },
  );

  it.each(HOSTILE)(
    'WP-810 the callback re-checks a stored returnTo as defence in depth (%s)',
    async (hostile) => {
      const { password } = loginOptions();
      const forged = { codeVerifier: 'v', state: 's', nonce: 'n', returnTo: hostile };
      jar.set(LOGIN_COOKIE, { value: await sealData(forged, { password: String(password) }) });
      const res = await callback.GET(
        new Request('http://localhost:3000/auth/callback?code=c&state=s'),
      );
      expect(res.status).toBe(302);
      expect(res.headers.get('location')).toBe('http://localhost:3000/');
    },
  );

  it('WP-810 REQ-API-006 production sends the persisted document: one signInOptions field, no alias', async () => {
    fetchMock.mockResolvedValue(Response.json({ data: { signInOptions: null } }));
    expect(await signInOptionsFor('a@b.example', true)).toBeNull();
    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    const body = JSON.parse(String(init.body));
    expect(body).not.toHaveProperty('query');
    expect(body.documentId).toBe(SignInOptionsQuery.__meta__?.hash);
    const [op] = parse(SignInOptionsQuery.toString()).definitions;
    const fields = op?.kind === 'OperationDefinition' ? op.selectionSet.selections : [];
    expect(fields).toHaveLength(1);
    expect(fields[0]).toMatchObject({ kind: 'Field', name: { value: 'signInOptions' } });
    expect(fields[0]).not.toHaveProperty('alias.value');
  });

  it('WP-810 AC4 REQ-WEB-007 the page asks for the email with a labelled field and lists no domain', async () => {
    render(await SignInPage({ searchParams: Promise.resolve({ returnTo: '/invite/abc' }) }));
    const form = screen.getByRole('form', { name: 'Sign in' });
    expect(form.getAttribute('method')).toBe('post');
    expect(form.getAttribute('action')).toBe('/auth/login');
    const email = screen.getByLabelText('Work email');
    expect(email.getAttribute('type')).toBe('email');
    expect(email.getAttribute('autocomplete')).toBe('username');
    expect((form.querySelector('input[name="returnTo"]') as HTMLInputElement).value).toBe(
      '/invite/abc',
    );
    expect(screen.getByRole('button', { name: 'Continue' })).toBeDefined();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('WP-1004 AC3 AC8 REQ-WEB-019 Q-1160 the page links the landing page once, with no release wording', async () => {
    render(await SignInPage({ searchParams: Promise.resolve({}) }));
    const links = screen.getAllByRole('link');
    expect(links).toHaveLength(1);
    const about = screen.getByRole('link', { name: 'What Spur is for' });
    // A plain link: /welcome is a static page, not a console route.
    expect(about.getAttribute('href')).toBe('/welcome/index.html');
    // happy-dom gives import.meta.url an http scheme, so the paths start from the package folder.
    const repo = join(process.cwd(), '../..');
    const wording = pathToFileURL(join(repo, 'tools/docs-site/src/landing/wording.ts'));
    const { checkWording } = (await import(wording.href)) as {
      checkWording(file: string, content: string): unknown[];
    };
    expect(checkWording('sign-in', about.textContent ?? '')).toEqual([]);
    const home = readFileSync(join(repo, 'docs/guide/index.md'), 'utf8');
    const guideLink = home.match(/\[([^\]]+)\]\(\.\.\/welcome\/index\.html\)/g) ?? [];
    expect(guideLink).toHaveLength(1);
    expect(checkWording('docs/guide/index.md', guideLink[0] ?? '')).toEqual([]);
  });
});
