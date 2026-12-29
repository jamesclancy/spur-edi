import { expect, type Page, test } from '@playwright/test';
import { axeAnalyze, signIn, watchCspViolations } from './helpers.ts';

// WP-842 payload viewer on the production build (`pnpm test:e2e`), under the production CSP with
// no 'unsafe-eval' (Q-481). The mock API's presigned URLs point at payloads.mock.invalid, which
// nothing serves, so Playwright answers them with an EDIFACT file and the CORS header the payload
// bucket sends (infra/cdk storage stack).

const art = (n: number) => `f7000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const ACME = `/t/acme/trace/${art(1)}`;
// The mock API serves Acme's data to every tenant; Ada is a Viewer in Globex.
const GLOBEX = `/t/globex/trace/${art(1)}`;

const EDIFACT =
  "UNA:+.? 'UNB+UNOC:3+SENDER+RECEIVER+261229:1200+REF1'UNH+1+ORDERS:D:96A:UN'" +
  "BGM+220+PO?+1+9'FTX+AAI+++<script>alert(1)</script>'UNT+4+1'UNZ+1+REF1'";
const FORMATTED = [
  "UNA:+.? '",
  "UNB+UNOC:3+SENDER+RECEIVER+261229:1200+REF1'",
  "  UNH+1+ORDERS:D:96A:UN'",
  "    BGM+220+PO?+1+9'",
  "    FTX+AAI+++<script>alert(1)</script>'",
  "  UNT+4+1'",
  "UNZ+1+REF1'",
].join('\n');

async function servePayloads(page: Page): Promise<string[]> {
  const seen: string[] = [];
  await page.route('https://payloads.mock.invalid/**', async (route) => {
    seen.push(route.request().url());
    await route.fulfill({
      status: 200,
      headers: { 'access-control-allow-origin': '*', 'content-type': 'application/octet-stream' },
      body: EDIFACT,
    });
  });
  return seen;
}

const shownText = (page: Page) =>
  page.getByTestId('payload-text').evaluate((el) => el.textContent ?? '');

test('REQ-WEB-017 WP-842 AC1 AC5 AC12 AC13 an operator views, formats and copies a payload under the production CSP', async ({
  page,
  context,
}) => {
  const violations = await watchCspViolations(page);
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  const fetched = await servePayloads(page);
  await signIn(page, ACME);
  const details = page.getByTestId('node-details');
  await details.getByRole('button', { name: 'View payload' }).click();
  const viewer = details.getByTestId('payload-viewer');
  await expect(viewer.getByTestId('payload-text')).toBeVisible();
  expect(await shownText(page)).toBe(EDIFACT);
  expect(fetched).toHaveLength(1);
  await viewer.getByRole('button', { name: 'Format' }).click();
  await expect(viewer.getByRole('button', { name: 'Format' })).toHaveAttribute(
    'aria-pressed',
    'true',
  );
  expect(await shownText(page)).toBe(FORMATTED);
  // The hostile FTX text is shown, not run.
  expect(await page.locator('[data-testid="payload-viewer"] script').count()).toBe(0);
  // Q-1004: Format is for reading only; Copy raw copies the file as received.
  await viewer.getByRole('button', { name: 'Copy raw' }).click();
  await expect(viewer.getByText('Copied', { exact: true })).toBeVisible();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(EDIFACT);
  // The text region scrolls by keyboard.
  await viewer.getByRole('region', { name: /^Payload of / }).focus();
  await expect(viewer.getByRole('region', { name: /^Payload of / })).toBeFocused();
  for (const scheme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme: scheme });
    const result = await axeAnalyze(page, '[data-testid="payload-viewer"]');
    expect(
      result.violations.map((v) => `${scheme}: ${v.id} ${v.nodes.map((n) => n.html).join(' | ')}`),
    ).toEqual([]);
  }
  expect(violations).toEqual([]);
});

test('REQ-WEB-004 WP-842 AC10 a viewer has no View action on the trace view or the lists', async ({
  page,
}) => {
  await servePayloads(page);
  await signIn(page, GLOBEX);
  await expect(page.getByTestId('node-details').getByRole('heading', { level: 2 })).toBeVisible();
  await expect(page.getByRole('button', { name: 'View payload' })).toHaveCount(0);
  await page.goto('/t/globex/inbound');
  await expect(page.getByRole('table', { name: 'Inbound files' })).toBeVisible();
  await expect(page.getByRole('button', { name: /^View / })).toHaveCount(0);
  await page.goto(ACME);
  await expect(page.getByRole('button', { name: 'View payload' })).toBeVisible();
});
