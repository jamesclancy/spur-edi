import { readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, type Page, test } from '@playwright/test';
import { eventually, signIn } from './stack-helpers.ts';

// WP-842 AC14 on the local stack (`pnpm test:e2e:stack --grep @payload-viewer-journey`): an
// Operator sends an EDIFACT file through the demo route, opens its trace, views the payload,
// formats and copies it, and opens a document's Raw tab; a Viewer then sees no View action.
// The browser reads the presigned URL from the local payload bucket itself: s3-init gives the
// bucket its CORS rule (docker/s3/cors.xml). Tagged e2e-stack and payload-viewer-journey.

const RUN = Date.now().toString(36).toUpperCase();
const DEMO_DIR = process.env.E2E_DEMO_DIR ?? '';
/** The sample ORDERS D.96A file the dev seed writes (packages/db DEMO_SAMPLE_ORDERS). */
const ORDERS = join(DEMO_DIR, 'samples', 'orders.edi');

test.describe.configure({ mode: 'serial' });

const shownText = (page: Page) =>
  page.getByTestId('payload-text').evaluate((el) => el.textContent ?? '');

test('REQ-WEB-017 WP-842 AC14 @e2e-stack @payload-viewer-journey an operator views a payload; a viewer cannot', async ({
  page,
  context,
}) => {
  expect(DEMO_DIR, 'E2E_DEMO_DIR names the demo folder').not.toBe('');
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  // A fresh interchange reference, so the file is not a duplicate of an earlier journey's.
  const content = (await readFile(ORDERS, 'utf8')).replaceAll('DEMO0001', `V${RUN}`.slice(0, 14));
  const name = `view-${RUN}.edi`;
  const tmp = join(DEMO_DIR, `.${name}.part`);
  await writeFile(tmp, content);
  await rename(tmp, join(DEMO_DIR, 'inbound', name));

  await signIn(page, '/t/acme/inbound', 'operator@spur.local');
  await eventually(page, '/t/acme/inbound', async () => {
    await expect(page.getByRole('row').filter({ hasText: name })).toBeVisible({ timeout: 5_000 });
  });
  await page.getByRole('link', { name: `Open trace for ${name}` }).click();
  await expect(page).toHaveURL(/\/t\/acme\/trace\/[0-9a-f-]{36}$/);
  const details = page.getByTestId('node-details');
  await details.getByRole('button', { name: 'View payload' }).click();
  await expect(details.getByTestId('payload-text')).toBeVisible();
  expect(await shownText(page)).toBe(content);
  await details.getByRole('button', { name: 'Format' }).click();
  const formatted = await shownText(page);
  expect(formatted.split('\n')).toContain("  UNH+1+ORDERS:D:96A:UN'");
  await details.getByRole('button', { name: 'Copy raw' }).click();
  await expect(details.getByText('Copied', { exact: true })).toBeVisible();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(content);

  await page.goto('/t/acme/documents');
  await page
    .getByRole('button', { name: /^Details for ORDERS/ })
    .first()
    .click();
  const doc = page.getByRole('region', { name: 'Document details' });
  await doc.getByRole('tab', { name: 'Raw' }).click();
  await expect(doc.getByText(/Showing the file that holds this document/)).toBeVisible();
  await expect(doc.getByTestId('payload-text')).toContainText("UNH+1+ORDERS:D:96A:UN'");

  await context.clearCookies();
  await signIn(page, '/t/acme/inbound', 'viewer@spur.local');
  await expect(page.getByRole('row').filter({ hasText: name })).toBeVisible();
  await expect(page.getByRole('button', { name: /^View / })).toHaveCount(0);
  await page.getByRole('link', { name: `Open trace for ${name}` }).click();
  await expect(page.getByTestId('node-details')).toBeVisible();
  await expect(page.getByRole('button', { name: 'View payload' })).toHaveCount(0);
});
