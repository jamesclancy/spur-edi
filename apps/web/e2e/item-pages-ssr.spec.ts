import { expect, test } from '@playwright/test';
import { signIn } from './helpers.ts';

// The config item pages against the WP-008 mock API with JavaScript off: the server HTML alone, as
// the browser shows it before hydration (or when hydration never happens), carries the stored
// record. Mock fixture codes (packages/graphql/src/mocks/fixtures.ts).
const pages = [
  { screen: 'partners', item: 'GLOBEX', fields: { Code: 'GLOBEX', Name: 'Globex Buyer' } },
  { screen: 'channels', item: 'SFTP-IN', fields: { Code: 'SFTP-IN', Name: 'Globex SFTP inbox' } },
  {
    screen: 'routes',
    item: 'GLOBEX-ORDERS',
    fields: { Code: 'GLOBEX-ORDERS', Name: 'Globex orders' },
  },
  { screen: 'code-lists', item: 'UOM', fields: { Code: 'UOM', Name: 'Units of measure' } },
] as const;

for (const { screen, item, fields } of pages) {
  test(`REQ-WEB-004 Q-140 the ${screen} item page shows the stored values before hydration`, async ({
    page,
    browser,
  }) => {
    await signIn(page, `/t/acme/config/${screen}`);
    const context = await browser.newContext({
      storageState: await page.context().storageState(),
      javaScriptEnabled: false,
    });
    const noJs = await context.newPage();
    await noJs.goto(`/t/acme/config/${screen}`);
    await noJs.getByRole('link', { name: item, exact: true }).click();
    await expect(noJs).toHaveURL(new RegExp(`/config/${screen}/[^/?]+$`));
    for (const [label, value] of Object.entries(fields)) {
      await expect(noJs.getByLabel(new RegExp(`^${label}`)).first()).toHaveValue(value);
    }
    await context.close();
  });
}

test('REQ-WEB-004 Q-140 the translation rule item page shows the stored rule before hydration', async ({
  page,
  browser,
}) => {
  await signIn(page, '/t/acme/config/translations');
  const context = await browser.newContext({
    storageState: await page.context().storageState(),
    javaScriptEnabled: false,
  });
  const noJs = await context.newPage();
  await noJs.goto('/t/acme/config/translations');
  await noJs.locator('main table a[href*="/config/translations/"]').first().click();
  await expect(noJs).toHaveURL(/\/config\/translations\/[^/?]+$/);
  await expect(noJs.getByLabel(/^From message type/)).not.toHaveValue('');
  await context.close();
});
