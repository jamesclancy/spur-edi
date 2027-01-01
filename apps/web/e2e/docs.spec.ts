import { expect, type Page, test } from '@playwright/test';
import { axeBlocking, signIn, watchCspViolations } from './helpers.ts';

// WP-910 AC4 and AC5 (REQ-WEB-002, REQ-WEB-007, Q-1123): the guide the console serves under
// /docs, signed out, with the console's security headers and no script; an axe audit of three
// guide pages in both themes; and a help link from the Channels screen landing on its anchor.

const SAMPLED = ['/docs/index.html', '/docs/channels/index.html', '/docs/reference/errors.html'];

/** Records every request that leaves the console's origin. */
function watchOutside(page: Page, origin: string): string[] {
  const outside: string[] = [];
  page.on('request', (request) => {
    if (!request.url().startsWith(origin)) outside.push(request.url());
  });
  return outside;
}

test('WP-910 AC4 REQ-WEB-002 /docs loads signed out with the security headers and runs no script', async ({
  page,
  baseURL,
}) => {
  const origin = new URL(baseURL ?? '').origin;
  const outside = watchOutside(page, origin);
  const violations = await watchCspViolations(page);
  const response = await page.goto('/docs');
  expect(response?.status()).toBe(200);
  expect(new URL(page.url()).pathname).toBe('/docs/index.html');
  const headers = response?.headers() ?? {};
  expect(headers['content-security-policy']).toMatch(/default-src 'self'/);
  expect(headers['x-frame-options']).toBe('DENY');
  expect(headers['x-content-type-options']).toBe('nosniff');
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
  expect(await page.locator('script').count()).toBe(0);
  // A relative link inside the guide stays under /docs.
  await page.getByRole('navigation', { name: 'Guide' }).getByRole('link').nth(1).click();
  expect(new URL(page.url()).pathname).toMatch(/^\/docs\/.+\.html$/);
  expect(await page.locator('script').count()).toBe(0);
  expect(outside).toEqual([]);
  expect(violations).toEqual([]);
});

for (const colorScheme of ['light', 'dark'] as const) {
  test(`WP-910 AC5 REQ-WEB-007 three guide pages have no serious axe issue in the ${colorScheme} theme`, async ({
    page,
  }) => {
    await page.emulateMedia({ colorScheme });
    for (const path of SAMPLED) {
      await page.goto(path);
      await axeBlocking(page, `${path} (${colorScheme})`);
    }
  });
}

test('WP-910 AC2 AC3 AC5 help links from the Channels screen land on the guide page and the reference anchor', async ({
  page,
}) => {
  await signIn(page, '/t/acme/config/channels');
  const help = page.getByRole('banner').getByRole('link', { name: /^Help: .* in the user guide$/ });
  // Keyboard reachable: focus it and follow it with Enter.
  await help.focus();
  await expect(help).toBeFocused();
  await page.keyboard.press('Enter');
  await page.waitForURL(/\/docs\/channels\/index\.html$/);
  await expect(page.getByRole('heading', { level: 1, name: 'Channels' })).toBeVisible();

  await page.goBack();
  await page.getByRole('button', { name: 'New channel' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel('Direction').selectOption('OUT');
  await dialog.getByLabel('Type').selectOption('sftp');
  await dialog.getByRole('link', { name: /outbound sftp channel settings/i }).click();
  await page.waitForURL(/\/docs\/reference\/channels\/sftp\.html#sftp-out$/);
  await expect(page.locator('[id="sftp-out"]')).toBeInViewport();
});
