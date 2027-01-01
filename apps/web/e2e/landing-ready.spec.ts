import { expect, test } from '@playwright/test';
import { signIn } from './helpers.ts';
import { chooseFile, whenHydrated } from './landing/ready.ts';

// WP-1002b: the landing capture's readiness helpers (e2e/landing/ready.ts) on the real bundles
// screen against the mock API. The capture itself runs on the local stack only.

test('REQ-WEB-020 WP-1002b AC1 chooseFile leaves the bundle in a hydrated file field', async ({
  page,
}) => {
  // The mock API presigns uploads to this host; the browser's PUT is answered here.
  await page.route('https://payloads.mock.invalid/**', (route) =>
    route.fulfill({ status: 200, body: '' }),
  );
  await signIn(page, '/t/acme/admin/bundles');
  const form = page.getByRole('form', { name: 'Upload a bundle' });
  const input = form.getByLabel('Bundle file');
  await chooseFile(input, {
    name: 'ready.zip',
    mimeType: 'application/zip',
    buffer: Buffer.from('PK'),
  });
  expect(
    await input.evaluate((el: HTMLInputElement) => [...(el.files ?? [])].map((f) => f.name)),
  ).toEqual(['ready.zip']);
  await form.getByRole('button', { name: 'Upload and preview' }).click();
  await expect(page.getByText('Choose a bundle file (.zip) first')).toHaveCount(0);
  await expect(page.getByRole('region', { name: 'Preview of ready.zip' })).toBeVisible();
});

test('REQ-WEB-020 WP-1002b AC2 whenHydrated refuses an element React never hydrated', async ({
  page,
}) => {
  await signIn(page, '/t/acme/admin/bundles');
  await whenHydrated(page.getByRole('button', { name: 'Upload and preview' }));
  await page.evaluate(() => {
    const plain = document.createElement('button');
    plain.textContent = 'Not React';
    document.body.append(plain);
  });
  await expect(
    whenHydrated(page.getByRole('button', { name: 'Not React' }), { timeout: 1_000 }),
  ).rejects.toThrow();
});
