import { expect, type Page, test } from '@playwright/test';
import { axeBlocking, signIn } from './helpers.ts';

// WP-828 (REQ-WEB-012, REQ-PRT-010, REQ-WEB-007): "New partner from a model" from the seeded demo
// partner GLOBEX of the WP-008 mock API (SPEC-Q-1120), whose in-memory world lasts for the run, so
// codes carry a per-run suffix. The first channel save is failed on the wire to show Retry.
const RUN = Date.now().toString(36).slice(-5).toUpperCase();

async function fill(page: Page, legend: string, label: string, value: string) {
  await page
    .getByRole('group', { name: legend, exact: true })
    .getByLabel(label, { exact: true })
    .fill(value);
}

test('WP-828 AC1 AC2 AC3 AC6 REQ-WEB-012 REQ-WEB-007 a partner from GLOBEX, with a retried channel step', async ({
  page,
}) => {
  test.slow();
  const code = `NEW${RUN}`;
  let channelSaves = 0;
  await page.route('**/api/graphql', async (route) => {
    const body = route.request().postDataJSON() as { operationName?: string };
    if (body.operationName === 'UpsertChannel' && channelSaves++ === 0) {
      await route.fulfill({
        json: {
          data: {
            upsertChannel: {
              channel: null,
              errors: [
                {
                  field: ['input', 'settings', 'host'],
                  code: 'FIELD_INVALID',
                  message: 'Unreachable host',
                },
              ],
            },
          },
        },
      });
      return;
    }
    await route.fallback();
  });

  await signIn(page, '/t/acme/config/partners');
  await page.getByRole('link', { name: 'New partner from a model' }).click();
  await page.getByRole('link', { name: 'Use GLOBEX as the model' }).click();
  await expect(page.getByRole('heading', { name: 'Review the new partner' })).toBeVisible();
  await axeBlocking(page, 'new partner review', 'main');

  await fill(page, 'Partner', 'Code', code);
  await fill(page, 'Partner', 'Name', `New ${RUN}`);
  await fill(page, 'Partner', 'Identifier value (edifact ZZZ)', code);
  await fill(page, 'Channel like SFTP-IN', 'Code', `${code}-SFTP`);
  await fill(page, 'Channel like SFTP-IN', 'Name', 'New SFTP');
  await fill(page, 'Channel like SFTP-IN', 'host', 'sftp.new.example');
  await fill(page, 'Channel like AS2-OUT', 'Code', `${code}-AS2`);
  await fill(page, 'Channel like AS2-OUT', 'Name', 'New AS2');
  await fill(page, 'Channel like AS2-OUT', 'url', 'https://as2.new.example');
  await fill(page, 'Route like GLOBEX-ORDERS', 'Code', `${code}-ORDERS`);
  await fill(page, 'Route like GLOBEX-ORDERS', 'Name', 'New orders');
  await page.getByRole('button', { name: 'Create the partner and its items' }).click();

  const steps = page.getByRole('list', { name: 'Steps' });
  await expect(steps.locator('li[data-state="failed"]')).toContainText('Unreachable host');
  await expect(steps.locator('li[data-step="partner"]')).toHaveAttribute('data-state', 'done');
  await axeBlocking(page, 'new partner failed step', 'main');

  // AC3: a reload resumes at the failed step.
  await page.reload();
  await expect(steps.locator('li[data-state="failed"]')).toHaveCount(1);
  await page.getByRole('button', { name: 'Retry' }).click();

  await expect(page.getByRole('heading', { name: 'Which rule fires' })).toBeVisible();
  await expect(page.locator('li[data-check="copied"]')).toHaveCount(1);
  await expect(
    page
      .getByRole('region', { name: 'Channel secrets for an Admin' })
      .getByRole('link', { name: `${code}-SFTP` }),
  ).toBeVisible();
  await axeBlocking(page, 'new partner finished', 'main');

  await page.getByRole('button', { name: 'Finish and open the partner' }).click();
  await expect(page).toHaveURL(/\/config\/partners\/[^/?]+$/);
  await expect(page.getByRole('heading', { name: `Partner ${code}` })).toBeVisible();
});
