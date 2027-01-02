import { expect, test } from '@playwright/test';
import { axeBlocking, signIn } from './helpers.ts';

// WP-856: find a partner's documents by code or name, against the WP-008 mock API
// (packages/graphql/src/mocks/fixtures.ts). Its documents are dated 2026-12-21 and all involve the
// demo partner GLOBEX; none involves INITECH.
const WINDOW = 'from=2026-12-21T00%3A00%3A00Z&to=2026-12-21T23%3A59%3A59Z';

test('WP-856 AC7 AC3 the partner page links to Documents filtered to the partner', async ({
  page,
}) => {
  await signIn(page, '/t/acme/config/partners');
  await page.getByRole('link', { name: 'GLOBEX', exact: true }).click();
  await expect(page).toHaveURL(/\/config\/partners\/[^/?]+$/);
  const partnerId = decodeURIComponent(new URL(page.url()).pathname.split('/').pop() ?? '');
  await page.getByRole('link', { name: 'View documents' }).click();
  await expect(page).toHaveURL(/\/t\/acme\/documents\?partnerId=/);
  expect(new URL(page.url()).searchParams.get('partnerId')).toBe(partnerId);
  expect(new URL(page.url()).searchParams.get('range')).toBe('30d');
  await expect(page.getByLabel('Time range')).toHaveValue('30d');
  await expect(page.getByRole('combobox', { name: 'Partner' })).toHaveValue(
    'GLOBEX · Globex Buyer',
  );
});

test('WP-856 AC7 AC1 AC2 on Documents, picking a partner by name filters the rows and Back restores them', async ({
  page,
}) => {
  await signIn(page, `/t/acme/documents?${WINDOW}`);
  const rows = page.getByRole('table', { name: 'Documents', exact: true }).getByRole('row');
  await expect(rows.nth(1)).not.toHaveText('No results');
  const before = await rows.count();
  const picker = page.getByRole('combobox', { name: 'Partner' });
  const apply = page.getByRole('button', { name: 'Apply filters' });

  await picker.fill('Initech');
  await page.getByRole('option', { name: 'INITECH · Initech' }).click();
  await apply.click();
  await expect(page).toHaveURL(/partnerId=/);
  await expect(rows.nth(1)).toHaveText('No results');

  await page.goBack();
  await expect(page).not.toHaveURL(/partnerId=/);
  await expect(rows).toHaveCount(before);

  await picker.fill('globex buyer');
  await expect(page.getByRole('option', { name: 'GLOBEX · Globex Buyer' })).toBeVisible();
  await picker.press('ArrowDown');
  await picker.press('Enter');
  await expect(picker).toHaveValue('GLOBEX · Globex Buyer');
  await apply.click();
  await expect(page).toHaveURL(/partnerId=/);
  await expect(rows).toHaveCount(before);
  await page.reload();
  await expect(page.getByRole('combobox', { name: 'Partner' })).toHaveValue(
    'GLOBEX · Globex Buyer',
  );
});

for (const scheme of ['light', 'dark'] as const) {
  test(`WP-856 AC5 REQ-WEB-007 the partner picker with its matches open passes axe (${scheme})`, async ({
    page,
  }) => {
    await page.emulateMedia({ colorScheme: scheme });
    await signIn(page, `/t/acme/documents?${WINDOW}`);
    await page.getByRole('combobox', { name: 'Partner' }).fill('glo');
    await page.getByRole('option', { name: 'GLOBEX · Globex Buyer' }).waitFor();
    await page.getByRole('combobox', { name: 'Partner' }).press('ArrowDown');
    await axeBlocking(page, `documents partner picker (${scheme})`);
  });
}
