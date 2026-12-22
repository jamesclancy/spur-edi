import AxeBuilder from '@axe-core/playwright';
import { expect, type Page, test } from '@playwright/test';
import { signIn } from './helpers.ts';

// WP-515 Routes against the WP-008 mock API, whose in-memory world lasts for the run: names
// carry a per-run suffix so a rerun on the same server does not collide.
const RUN = Date.now().toString(36).slice(-5).toUpperCase();
const MISSING = '00000000-0000-4000-8000-000000000999';

async function axe(page: Page, where: string) {
  const result = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21aa', 'wcag22aa'])
    .analyze();
  const blocking = result.violations.filter(
    (v) => v.impact === 'serious' || v.impact === 'critical',
  );
  expect(blocking.map((v) => `${where}: ${v.id} ${v.help}`)).toEqual([]);
}

/** The mock API's presigned URLs point at payloads.mock.invalid, which nothing serves. */
async function interceptUploads(page: Page): Promise<{ method: string; body: string }[]> {
  const seen: { method: string; body: string }[] = [];
  await page.route('https://payloads.mock.invalid/**', async (route) => {
    seen.push({ method: route.request().method(), body: route.request().postData() ?? '' });
    await route.fulfill({ status: 200, body: '' });
  });
  return seen;
}

test('REQ-WEB-004 routes are created and edited end to end and the list shows the result', async ({
  page,
}) => {
  await signIn(page, '/t/acme/config/routes');
  const code = `ROUTE-${RUN}`;
  await page.getByRole('button', { name: 'New route' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel(/^Code/).fill(code);
  await dialog.getByLabel(/^Name/).fill('E2E route');
  await dialog.getByRole('button', { name: 'Add inbound legs' }).click();
  const inLeg = dialog.getByRole('group', { name: 'Inbound legs 1' });
  await inLeg.getByLabel(/^Channel/).selectOption('SFTP-IN');
  await dialog.getByRole('button', { name: 'Add outbound legs' }).click();
  const outLeg = dialog.getByRole('group', { name: 'Outbound legs 1' });
  await outLeg.getByLabel(/^Channel/).selectOption('AS2-OUT');
  await outLeg.getByLabel(/^To partner/).selectOption('GLOBEX');
  await outLeg.getByLabel('Kind').selectOption('window');
  await outLeg.getByLabel(/^Window seconds/).fill('120');
  await dialog.getByRole('button', { name: 'Save' }).click();
  await expect(dialog).toBeHidden();
  const row = page.getByRole('row').filter({ hasText: code });
  await expect(row).toContainText('AS2-OUT (window 120 s)');
  await expect(row).toContainText('SFTP-IN: */5 * * * * (UTC)');

  await row.getByRole('button', { name: `Edit ${code}` }).click();
  const edit = page.getByRole('dialog');
  await expect(
    edit.getByRole('group', { name: 'Outbound legs 1' }).getByLabel(/^To partner/),
  ).toHaveValue('GLOBEX');
  await edit.getByLabel(/^Name/).fill('E2E route renamed');
  await edit.getByLabel('Active').uncheck();
  await edit.getByRole('button', { name: 'Save' }).click();
  await expect(edit).toBeHidden();
  await expect(page.getByRole('row').filter({ hasText: code })).toContainText('E2E route renamed');
  await expect(page.getByRole('row').filter({ hasText: code })).toContainText('Inactive');

  await page.getByLabel('Search').fill(code);
  await page.getByRole('button', { name: 'Apply filters' }).click();
  await expect(page).toHaveURL(new RegExp(`search=${code}`));
  await expect(page.getByRole('row')).toHaveCount(2);
});

test('REQ-API-005 route dry run uploads the sample to the presigned URL and shows the outputs', async ({
  page,
}) => {
  const uploads = await interceptUploads(page);
  await signIn(page, '/t/acme/config/routes');
  await page.getByRole('button', { name: 'Dry run GLOBEX-ORDERS' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel('Sample file').setInputFiles({
    name: 'orders.edi',
    mimeType: 'application/octet-stream',
    buffer: Buffer.from("UNB+UNOC:3+GLOBEX+ACME'"),
  });
  await dialog.getByRole('button', { name: 'Upload and dry run' }).click();
  await expect(dialog.getByText(/^Dry run passed: 1 document, 1 output, 0 issues/)).toBeVisible();
  await expect(dialog.getByRole('table', { name: 'Outputs' })).toContainText(
    'GLOBEX-ORDERS-dry-run.edi',
  );
  expect(uploads).toEqual([{ method: 'PUT', body: "UNB+UNOC:3+GLOBEX+ACME'" }]);
});

test('REQ-WEB-004 a viewer sees Routes read-only', async ({ page }) => {
  await signIn(page, '/t/globex/config/routes'); // Globex membership is Viewer
  await expect(page.getByRole('table', { name: 'Routes' })).toBeVisible();
  await expect(page.getByRole('button', { name: /New route|Dry run/ })).toHaveCount(0);
});

test('REQ-WEB-004 the route item page opens its route and shows not found for an unknown id', async ({
  page,
}) => {
  await signIn(page, '/t/acme/config/routes');
  await page.getByRole('link', { name: 'GLOBEX-ORDERS' }).click();
  await expect(page.getByRole('heading', { name: 'Route GLOBEX-ORDERS' })).toBeVisible();
  await expect(page.getByLabel(/^Name/)).toHaveValue('Globex orders');
  await expect(page.getByRole('button', { name: 'Save' })).toBeVisible();

  await page.goto(`/t/acme/config/routes/${MISSING}`);
  await expect(page.getByRole('heading', { name: 'Route not found' })).toBeVisible();
});

for (const scheme of ['light', 'dark'] as const) {
  test(`REQ-WEB-007 the routes screen, route form, dry run and item page pass axe in the ${scheme} theme`, async ({
    page,
  }) => {
    await interceptUploads(page);
    await page.emulateMedia({ colorScheme: scheme });
    await signIn(page, '/t/acme/config/routes');
    await axe(page, 'routes');
    await page.getByRole('button', { name: 'Edit GLOBEX-ORDERS' }).click();
    await axe(page, 'route form');
    await page.keyboard.press('Escape');
    await page.getByRole('button', { name: 'New route' }).click();
    await page.getByRole('dialog').getByRole('button', { name: 'Save' }).click();
    await expect(page.getByRole('dialog').getByRole('alert').first()).toBeVisible();
    await axe(page, 'route form with errors');
    await page.keyboard.press('Escape');
    await page.getByRole('button', { name: 'Dry run GLOBEX-ORDERS' }).click();
    await page
      .getByRole('dialog')
      .getByLabel('Sample file')
      .setInputFiles({
        name: 'orders.edi',
        mimeType: 'application/octet-stream',
        buffer: Buffer.from('UNB'),
      });
    await page.getByRole('dialog').getByRole('button', { name: 'Upload and dry run' }).click();
    await expect(page.getByRole('dialog').getByRole('table', { name: 'Outputs' })).toBeVisible();
    await axe(page, 'dry run result');
    await page.keyboard.press('Escape');
    await page.getByRole('link', { name: 'GLOBEX-ORDERS' }).click();
    await expect(page.getByRole('heading', { name: 'Route GLOBEX-ORDERS' })).toBeVisible();
    await axe(page, 'route item page');
    await page.goto(`/t/acme/config/routes/${MISSING}`);
    await axe(page, 'route not found');
  });
}

test('REQ-WEB-007 the route form is usable by keyboard with labelled fields and announced errors', async ({
  page,
}) => {
  await signIn(page, '/t/acme/config/routes');
  await page.getByRole('button', { name: 'New route' }).focus();
  await page.keyboard.press('Enter');
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByLabel(/^Code/)).toBeFocused();
  await dialog.getByRole('button', { name: 'Save' }).focus();
  await page.keyboard.press('Enter');
  await expect(dialog.getByRole('alert').first()).toHaveText('Code is required');
  await expect(dialog.getByLabel(/^Code/)).toBeFocused();
  await expect(dialog.getByLabel(/^Code/)).toHaveAttribute('aria-invalid', 'true');
  await page.keyboard.type(`KEY-${RUN}`);
  await page.keyboard.press('Tab');
  await expect(dialog.getByLabel(/^Name/)).toBeFocused();
  // Legs are added from the keyboard too; the new leg's channel is labelled.
  await dialog.getByRole('button', { name: 'Add inbound legs' }).focus();
  await page.keyboard.press('Enter');
  await expect(
    dialog.getByRole('group', { name: 'Inbound legs 1' }).getByLabel(/^Channel/),
  ).toBeVisible();
});
