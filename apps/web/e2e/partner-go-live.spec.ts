import { expect, test } from '@playwright/test';
import { axeBlocking, signIn } from './helpers.ts';

// WP-829 (REQ-WEB-013): the go-live checklist on the seeded demo partner GLOBEX of the WP-008
// mock API (packages/graphql/src/mocks/fixtures.ts). Its route GLOBEX-ORDERS sends to it without
// the test indicator, and the fixtures hold no test documents. The channels item depends on the
// wall clock against the fixtures' fixed last-success times, so it is not asserted.
test('WP-829 AC1 AC2 AC4 REQ-WEB-013 the demo partner page shows the go-live checklist', async ({
  page,
}) => {
  await signIn(page, '/t/acme/config/partners');
  await page.getByRole('link', { name: 'GLOBEX', exact: true }).click();
  await expect(page).toHaveURL(/\/config\/partners\/[^/?]+$/);
  const panel = page.getByRole('region', { name: 'Go-live checklist' });
  await expect(panel).toBeVisible();
  const item = (key: string) => panel.locator(`li[data-item="${key}"]`);
  await expect(panel.locator('li[data-item]')).toHaveCount(4);
  await expect(item('testIndicatorOff')).toHaveAttribute('data-state', 'done');
  await expect(item('inboundTranslated')).toHaveAttribute('data-state', 'missing');
  await expect(item('testExchanged')).toHaveAttribute('data-state', 'missing');
  await expect(
    item('testExchanged').getByRole('link', { name: 'Open route GLOBEX-ORDERS' }),
  ).toBeVisible();
  await expect(item('channels').getByRole('link', { name: 'SFTP-IN', exact: true })).toBeVisible();
  await expect(item('channels').getByRole('link', { name: 'AS2-OUT', exact: true })).toBeVisible();
  await axeBlocking(page, 'partner go-live checklist', '[data-go-live-checklist]');
  await item('testExchanged').getByRole('link', { name: 'Open route GLOBEX-ORDERS' }).click();
  await expect(page).toHaveURL(/\/config\/routes\/[^/?]+$/);
});
