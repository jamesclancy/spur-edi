import { expect, type Page, test } from '@playwright/test';
import { axeBlocking, signIn } from './helpers.ts';

// The mock API's fixtures are dated 2026-12-21, so every URL carries an explicit window.
const WINDOW = 'from=2026-12-21T00%3A00%3A00Z&to=2026-12-21T23%3A59%3A59Z';

/**
 * Waits until the palette listens for Ctrl-K (WP-722): the server-rendered button is visible
 * before hydration, so a shortcut pressed then would be lost. The marker is set by the effect
 * that adds the listener.
 */
async function paletteReady(page: Page): Promise<void> {
  await page.locator('button[data-shortcuts="ready"]').waitFor();
}

test('REQ-WEB-005 a filter change updates the URL and the URL restores the same rows', async ({
  page,
  context,
}) => {
  await signIn(page, `/t/acme/inbound?${WINDOW}`);
  const table = page.getByRole('table', { name: 'Inbound files' });
  await expect(table.getByRole('cell', { name: 'orders-4711.edi', exact: true })).toBeVisible();
  await expect(table.getByRole('cell', { name: 'broken.edi', exact: true })).toBeVisible();
  await page.getByLabel('Filename').fill('broken');
  await page.getByRole('button', { name: 'Apply filters' }).click();
  await expect(page).toHaveURL(/filename=broken/);
  await expect(table.getByRole('cell', { name: 'orders-4711.edi', exact: true })).toHaveCount(0);
  const rows = await table.getByRole('row').allTextContents();
  const second = await context.newPage();
  await second.goto(page.url());
  const again = second.getByRole('table', { name: 'Inbound files' });
  await expect(again.getByRole('cell', { name: 'broken.edi', exact: true })).toBeVisible();
  expect(await again.getByRole('row').allTextContents()).toEqual(rows);
});

test('REQ-WEB-005 the Errors screen renders from the mock API and pages on the server', async ({
  page,
}) => {
  await signIn(page, `/t/acme/errors?${WINDOW}`);
  const table = page.getByRole('table', { name: 'Errors' });
  await expect(table.getByRole('cell', { name: 'PARSE_SYNTAX', exact: true })).toBeVisible();
  const pages = page.getByRole('navigation', { name: 'Errors pages' });
  await expect(pages.getByRole('button', { name: 'Next page' })).toBeDisabled();
});

test('REQ-ACK-003 WP-507b AC1 AC4 AC5 a rejected file shows under Rejected by partner and resends', async ({
  page,
  context,
}) => {
  await signIn(page, `/t/acme/errors?${WINDOW}`);
  const rejected = page.getByRole('table', { name: 'Rejected by partner' });
  const row = rejected.getByRole('row').filter({ hasText: 'X12-850-000000018.edi' });
  await expect(row.getByRole('cell', { name: 'ACK_REJECTED', exact: true })).toBeVisible();
  await expect(row.getByRole('cell', { name: 'GLOBEX', exact: true })).toBeVisible();
  const errors = page.getByRole('table', { name: 'Errors', exact: true });
  await expect(errors.getByRole('cell', { name: 'X12-850-000000018.edi' })).toHaveCount(0);
  // AC5: the rejected list keeps its filters under its own prefix; a link restores both lists.
  const filters = page
    .locator('form')
    .filter({ has: page.getByLabel('Filename') })
    .nth(1);
  await filters.getByLabel('Filename').fill('X12');
  await filters.getByRole('button', { name: 'Apply filters' }).click();
  await expect(page).toHaveURL(/rejected\.filename=X12/);
  await expect(errors.getByRole('cell', { name: 'broken.edi', exact: true })).toBeVisible();
  const second = await context.newPage();
  await second.goto(page.url());
  await expect(
    second
      .getByRole('table', { name: 'Rejected by partner' })
      .getByRole('cell', { name: 'X12-850-000000018.edi', exact: true }),
  ).toBeVisible();
  await expect(
    second
      .getByRole('table', { name: 'Errors', exact: true })
      .getByRole('cell', { name: 'broken.edi', exact: true }),
  ).toBeVisible();
  // AC4: resend the selected file and show the run.
  await page.getByRole('checkbox', { name: 'Select X12-850-000000018.edi' }).check();
  await page.getByRole('button', { name: 'Resend selected (1)' }).click();
  await expect(page.getByRole('status').filter({ hasText: /Resend started run/ })).toBeVisible();
});

test('section 14 Dashboard numbers drill into a list that reproduces them', async ({ page }) => {
  await signIn(page, `/t/acme/?${WINDOW}`);
  const totals = page.getByRole('region', { name: 'Totals' });
  const received = totals.getByRole('link').first();
  const filesReceived = Number(await received.textContent());
  expect(filesReceived).toBe(3);
  await received.click();
  await expect(page).toHaveURL(/\/t\/acme\/inbound\?/);
  await expect(page.getByRole('table', { name: 'Inbound files' }).getByRole('row')).toHaveCount(
    filesReceived + 1,
  );
  await page.goBack();
  const errors = totals.getByRole('link').nth(3);
  const errorCount = Number(await errors.textContent());
  await errors.click();
  await expect(page).toHaveURL(/\/t\/acme\/errors\?/);
  await expect(page.getByRole('table', { name: 'Errors' }).getByRole('row')).toHaveCount(
    errorCount + 1,
  );
});

test('REQ-WEB-004 a viewer sees no action controls; an operator sees them', async ({ page }) => {
  // In the mock API, Ada is an admin of acme and a viewer of globex (the mock serves acme's data).
  await signIn(page, `/t/globex/inbound?${WINDOW}`);
  const table = page.getByRole('table', { name: 'Inbound files' });
  await expect(table.getByRole('cell', { name: 'broken.edi', exact: true })).toBeVisible();
  await expect(
    page.getByRole('button', { name: /View|Download|Reprocess|Retry|Discard/ }),
  ).toHaveCount(0);
  await page.goto(`/t/globex/errors?${WINDOW}`);
  await expect(page.getByRole('heading', { name: 'Not authorized' })).toBeVisible();
  await page.goto(`/t/acme/inbound?${WINDOW}`);
  await expect(page.getByRole('button', { name: 'Download broken.edi' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'View broken.edi' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Reprocess broken.edi' })).toBeVisible();
  await page.goto(`/t/acme/errors?${WINDOW}`);
  await expect(page.getByRole('button', { name: /Retry selected/ })).toBeVisible();
  await expect(page.getByRole('button', { name: /Discard selected/ })).toBeVisible();
});

test('section 14 Errors retry and discard by keyboard', async ({ page }) => {
  await signIn(page, `/t/acme/errors?${WINDOW}`);
  const box = page.getByRole('checkbox', { name: 'Select broken.edi' });
  await box.focus();
  await page.keyboard.press('Space');
  await expect(box).toBeChecked();
  await page.getByRole('button', { name: 'Retry selected (1)' }).focus();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('status').filter({ hasText: 'Retry started run' })).toBeVisible();
  await box.focus();
  await page.keyboard.press('Space');
  await page.getByRole('button', { name: 'Discard selected (1)' }).focus();
  await page.keyboard.press('Enter');
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByRole('button', { name: 'Discard' })).toBeDisabled();
  await dialog.getByLabel('Reason').fill('Duplicate file');
  await dialog.getByRole('button', { name: 'Discard' }).click();
  await expect(page.getByRole('status').filter({ hasText: 'Discarded 1 of 1' })).toBeVisible();
});

test('REQ-WEB-010 Q-140 Ctrl-K finds artifacts and partners and Enter navigates', async ({
  page,
}) => {
  await signIn(page, '/t/acme/');
  await page.getByRole('heading', { name: 'Dashboard' }).waitFor();
  await paletteReady(page);
  await page.keyboard.press('Control+k');
  const input = page.getByRole('combobox');
  await input.fill('broken');
  await expect(page.getByRole('option', { name: /broken\.edi/ })).toBeVisible();
  await input.fill('00000017');
  await expect(page.getByRole('option', { name: /PO-4711 · 00000017/ }).first()).toBeVisible();
  await input.fill('GLOBEX');
  await expect(page.getByRole('option', { name: /GLOBEX · Globex Buyer/ })).toBeVisible();
  await input.fill('PO-4711');
  await expect(page.getByRole('option', { name: /PO-4711/ }).first()).toBeVisible();
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(/\/t\/acme\/trace\/f7/);
  await page.keyboard.press('Meta+k');
  await page.getByRole('combobox').fill('GLOBEX');
  const partner = page.getByRole('option', { name: /GLOBEX · Globex Buyer/ });
  await partner.waitFor();
  // GLOBEX also prefixes the outbound filename GLOBEX-000000017.edi, listed first.
  await page.keyboard.press('ArrowDown');
  await expect(partner).toHaveAttribute('aria-selected', 'true');
  await page.keyboard.press('Enter');
  // Only the generated item path is checked; the item page itself comes with WP-515.
  await expect(page).toHaveURL(/\/t\/acme\/config\/partners\/[^/?]+$/);
});

test('REQ-WEB-004 Q-151 a viewer finds a partner in the palette and opens its item path', async ({
  page,
}) => {
  // Ada is a viewer of globex in the mock API.
  await signIn(page, '/t/globex/');
  await page.getByRole('heading', { name: 'Dashboard' }).waitFor();
  await paletteReady(page);
  await page.keyboard.press('Control+k');
  await page.getByRole('combobox').fill('Globex Buyer');
  const partner = page.getByRole('option', { name: /GLOBEX · Globex Buyer/ });
  await partner.click();
  await expect(page).toHaveURL(/\/t\/globex\/config\/partners\/[^/?]+$/);
});

const SCREENS = [`/t/acme/?${WINDOW}`, `/t/acme/errors?${WINDOW}`, `/t/acme/inbound?${WINDOW}`];

for (const scheme of ['light', 'dark'] as const) {
  test(`REQ-WEB-007 monitoring screens pass axe in the ${scheme} theme`, async ({ page }) => {
    await page.emulateMedia({ colorScheme: scheme });
    await signIn(page, SCREENS[0]);
    for (const path of SCREENS) {
      await page.goto(path);
      await page.getByRole('table').first().waitFor();
      if (path.includes('/errors')) {
        await page.getByRole('cell', { name: 'ACK_REJECTED', exact: true }).waitFor();
      }
      await axeBlocking(page, path);
    }
    await paletteReady(page);
    await page.keyboard.press('Control+k');
    await page.getByRole('combobox').fill('GLOBEX');
    await page.getByRole('option').first().waitFor();
    await axeBlocking(page, 'palette', '[role="dialog"]');
  });
}
