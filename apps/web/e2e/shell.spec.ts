import { expect, test } from '@playwright/test';
import { apiRequests, axeBlocking, JWT, manifest, signIn, watchCspViolations } from './helpers.ts';

test('REQ-WEB-002 an unauthenticated visit to /t/<slug>/ signs in with PKCE and returns to the page', async ({
  page,
}) => {
  const authorize = await signIn(page, '/t/acme/runs');
  expect(authorize.searchParams.get('code_challenge_method')).toBe('S256');
  expect(authorize.searchParams.get('state')).toBeTruthy();
  expect(authorize.searchParams.get('nonce')).toBeTruthy();
  await expect(page).toHaveURL(/\/t\/acme\/runs$/);
  await expect(page.getByRole('heading', { level: 1, name: 'Runs' })).toBeVisible();
});

test('REQ-WEB-001 WP-603b AC8 sign-in and sign-out use the pool client settings: code grant, openid email profile, its callback and logout URLs', async ({
  page,
}) => {
  const base = process.env.E2E_BASE_URL ?? '';
  const authorize = await signIn(page, '/t/acme/runs');
  expect(authorize.searchParams.get('response_type')).toBe('code');
  expect(authorize.searchParams.get('scope')).toBe('openid email profile');
  expect(authorize.searchParams.get('redirect_uri')).toBe(`${base}/auth/callback`);
  expect(authorize.searchParams.get('client_id')).toBe('spur-web');
  await expect(page.getByRole('heading', { level: 1, name: 'Runs' })).toBeVisible();
  const logout = await page.request.post('/auth/logout', { maxRedirects: 0 });
  expect(logout.status()).toBe(303);
  const endSession = new URL(logout.headers().location ?? '');
  expect(endSession.pathname).toMatch(/\/spur-local\//);
  expect(endSession.searchParams.get('post_logout_redirect_uri')).toBe(`${base}/`);
});

test('REQ-WEB-001 client JavaScript cannot read any token', async ({ page, context }) => {
  const bodies: string[] = [];
  page.on('response', async (res) => {
    if (res.url().startsWith(process.env.E2E_BASE_URL ?? '-') && res.status() < 300) {
      bodies.push(await res.text().catch(() => ''));
    }
  });
  await signIn(page);
  await page.getByRole('button', { name: /Switch tenant/ }).waitFor();
  await page.waitForLoadState('networkidle');
  const cookie = (await context.cookies()).find((c) => c.name === 'spur_session');
  expect(cookie).toMatchObject({ httpOnly: true, sameSite: 'Lax' });
  expect(cookie?.value).not.toMatch(JWT);
  expect(await page.evaluate(() => document.cookie)).not.toContain('spur_session');
  // The API did receive JWT bearer tokens, so the pattern is meaningful; the browser never did.
  expect((await apiRequests()).some((r) => JWT.test(r.authorization ?? ''))).toBe(true);
  expect(bodies.length).toBeGreaterThan(3);
  for (const body of bodies) expect(body).not.toMatch(JWT);
});

test('REQ-WEB-002 an access token near expiry is refreshed server-side for the next render', async ({
  page,
  context,
}) => {
  await signIn(page);
  const before = (await apiRequests()).at(-1)?.authorization;
  const cookieBefore = (await context.cookies()).find((c) => c.name === 'spur_session')?.value;
  // e2e/run.ts makes tokens older than 10 s due for refresh.
  await page.waitForTimeout(11_000);
  const count = (await apiRequests()).length;
  await page.reload();
  await expect(page.getByRole('heading', { level: 1, name: 'Dashboard' })).toBeVisible();
  const after = (await apiRequests()).slice(count).find((r) => r.operationName === 'ShellMe');
  expect(after?.authorization).toMatch(/^Bearer /);
  expect(after?.authorization).not.toBe(before);
  const cookieAfter = (await context.cookies()).find((c) => c.name === 'spur_session')?.value;
  expect(cookieAfter).not.toBe(cookieBefore);
});

test('REQ-WEB-003 tenant switcher changes the URL, and a slug without membership is refused', async ({
  page,
}) => {
  await signIn(page);
  await page.getByRole('button', { name: /Switch tenant/ }).focus();
  await page.keyboard.press('Enter');
  await page.getByRole('menuitem', { name: 'Globex Inc' }).waitFor();
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('ArrowDown');
  await expect(page.getByRole('menuitem', { name: 'Globex Inc' })).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(/\/t\/globex$/);
  // Globex membership is Viewer: config screens and Counters and state are offered read-only,
  // Operator-only screens are not (REQ-WEB-004, Q-151, Q-225).
  const nav = page.getByRole('navigation', { name: 'Main' });
  await expect(nav.getByRole('link', { name: 'Runs' })).toBeVisible();
  await expect(nav.getByRole('link', { name: 'Errors' })).toHaveCount(0);
  await expect(nav.getByRole('link', { name: 'Partners' })).toBeVisible();
  await expect(nav.getByRole('link', { name: 'Counters and state' })).toBeVisible();
  await page.goto('/t/initech/');
  await expect(page.getByRole('heading', { name: 'Not authorized' })).toBeVisible();
  await page.goto('/');
  await expect(page.getByRole('link', { name: 'Acme Corp' })).toBeVisible();
});

test('REQ-WEB-001 server and client components send the same typed document with the bearer token', async ({
  page,
}) => {
  const browserCalls: { body: string; authorization?: string }[] = [];
  page.on('request', (req) => {
    if (req.url().includes('/graphql')) {
      browserCalls.push({ body: req.postData() ?? '', authorization: req.headers().authorization });
    }
  });
  const start = (await apiRequests()).length;
  await signIn(page);
  await page.waitForLoadState('networkidle');
  // The browser only ever calls the same-origin handler, without a token.
  expect(browserCalls.length).toBeGreaterThan(0);
  for (const call of browserCalls) expect(call.authorization).toBeUndefined();
  expect(browserCalls.map((c) => JSON.parse(c.body).operationName)).toContain('ShellMe');
  const shellMe = (await apiRequests()).slice(start).filter((r) => r.operationName === 'ShellMe');
  // One from the server layout, one from the client switcher through /api/graphql.
  expect(shellMe.length).toBeGreaterThanOrEqual(2);
  for (const r of shellMe) expect(r.authorization).toMatch(/^Bearer /);
  expect(new Set(shellMe.map((r) => r.documentId)).size).toBe(1);
  expect(shellMe.some((r) => r.tenant === 'acme')).toBe(true);
});

test('REQ-API-006 every operation the production build sends goes by hash', async ({ page }) => {
  await signIn(page);
  await page.waitForLoadState('networkidle');
  const known = manifest();
  const seen = await apiRequests();
  expect(seen.length).toBeGreaterThan(0);
  for (const r of seen) {
    expect(r.hasQuery).toBe(false);
    expect(known[r.documentId ?? '']).toBeDefined();
  }
});

test('WP-520 AC5 REQ-WEB-004 Q-151 a viewer sees Partners in navigation and can open config screens', async ({
  page,
}) => {
  // Ada is a Viewer in Globex.
  await signIn(page, '/t/globex/');
  const nav = page.getByRole('navigation', { name: 'Main' });
  for (const name of [
    'Partners',
    'Channels',
    'Routes',
    'Translations',
    'Grammars',
    'Mapping studio',
    'Code lists',
  ]) {
    await expect(nav.getByRole('link', { name })).toBeVisible();
  }
  await nav.getByRole('link', { name: 'Partners' }).click();
  await expect(page).toHaveURL(/\/t\/globex\/config\/partners$/);
  await expect(page.getByRole('heading', { level: 1, name: 'Partners' })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Not authorized' })).toHaveCount(0);
  for (const path of ['config/partners/p1', 'config/routes/r1', 'config/mappings/m1']) {
    await page.goto(`/t/globex/${path}`);
    await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Not authorized' })).toHaveCount(0);
  }
  // Q-225: Counters and state opens read-only for a Viewer.
  await page.goto('/t/globex/config/counters');
  await expect(page.getByRole('heading', { level: 1, name: 'Counters and state' })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Not authorized' })).toHaveCount(0);
});

const PAGES = [
  '/t/acme/',
  '/t/acme/config/partners',
  '/t/globex/config/partners',
  '/t/acme/admin/audit',
  // CR-042: the alert rules screen under Admin.
  '/t/acme/admin/alert-rules',
  // CR-092 (WP-814): the webhooks screen under Admin.
  '/t/acme/admin/webhooks',
  // WP-810: the tenant's identity provider screen under Admin.
  '/t/acme/admin/sign-in',
  '/',
  '/t/initech/',
];

for (const scheme of ['light', 'dark'] as const) {
  test(`REQ-WEB-007 shell pages pass axe in the ${scheme} theme`, async ({ page }) => {
    await page.emulateMedia({ colorScheme: scheme });
    await signIn(page);
    for (const path of PAGES) {
      await page.goto(path);
      await page.waitForLoadState('networkidle');
      expect(await page.evaluate(() => document.documentElement.classList.contains('dark'))).toBe(
        scheme === 'dark',
      );
      await axeBlocking(page, path);
    }
  });
}

test('REQ-WEB-007 every navigation entry and the tenant switcher work by keyboard with visible focus', async ({
  page,
}) => {
  await signIn(page);
  const nav = page.getByRole('navigation', { name: 'Main' });
  const titles = await nav.getByRole('link').allTextContents();
  // Section 14 screens, two entries for Users and keys, Alert rules (CR-042), Webhooks (CR-092),
  // Sign-in (CR-091).
  expect(titles).toHaveLength(22);
  const reached = new Set<string>();
  let switcher = false;
  for (let i = 0; i < 40 && reached.size < titles.length; i++) {
    await page.keyboard.press('Tab');
    const focused = await page.evaluate(() => {
      const el = document.activeElement as HTMLElement | null;
      if (!el) return null;
      const style = getComputedStyle(el);
      return {
        text: el.textContent?.trim() ?? '',
        inNav: Boolean(el.closest('nav[aria-label="Main"]')),
        label: el.getAttribute('aria-label') ?? '',
        visible: style.outlineStyle !== 'none' && Number.parseFloat(style.outlineWidth) >= 2,
      };
    });
    if (!focused) continue;
    if (focused.label.includes('Switch tenant')) switcher = focused.visible;
    if (focused.inNav) {
      expect(focused.visible, `focus ring on ${focused.text}`).toBe(true);
      reached.add(focused.text);
    }
  }
  expect(switcher).toBe(true);
  expect([...reached].sort()).toEqual([...titles].sort());
  await nav.getByRole('link', { name: 'Audit log' }).focus();
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(/\/t\/acme\/admin\/audit$/);
  await expect(page.getByRole('link', { name: 'Audit log' })).toHaveAttribute(
    'aria-current',
    'page',
  );
});

test('R-06 Q-481 the signed-in dashboard renders under the CSP and the browser reports no violation', async ({
  page,
}) => {
  const violations = await watchCspViolations(page);
  await signIn(page);
  await expect(page.getByRole('heading', { level: 1, name: 'Dashboard' })).toBeVisible();
  await page.getByRole('button', { name: /Switch tenant/ }).waitFor();
  await page.waitForLoadState('networkidle');
  // The nonce'd theme script ran: it sets the color scheme before first paint.
  expect(await page.evaluate(() => document.documentElement.style.colorScheme)).toMatch(
    /^(light|dark)$/,
  );

  // Every script in the served HTML is allowed by the policy it was served with.
  const res = await page.request.get('/t/acme/');
  const csp = res.headers()['content-security-policy'] ?? '';
  expect(csp).toContain("frame-ancestors 'none'");
  // Q-481: no eval for anything, and inline script only with the nonce.
  const scriptSrc = csp.split(';').find((d) => d.trim().startsWith('script-src')) ?? '';
  expect(csp).not.toContain("'unsafe-eval'");
  expect(scriptSrc).not.toContain("'unsafe-inline'");
  expect(res.headers()['x-frame-options']).toBe('DENY');
  const nonce = /'nonce-([^']+)'/.exec(csp)?.[1];
  expect(nonce).toBeTruthy();
  const scripts = [...(await res.text()).matchAll(/<script\b([^>]*)>/g)].map((m) => m[1] ?? '');
  expect(scripts.length).toBeGreaterThan(0);
  for (const attrs of scripts) {
    const src = /\bsrc="([^"]+)"/.exec(attrs)?.[1];
    if (src) expect(new URL(src, res.url()).origin).toBe(new URL(res.url()).origin);
    else expect(attrs).toContain(`nonce="${nonce}"`);
  }
  expect(violations).toEqual([]);
});
