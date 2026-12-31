import { expect, test } from '@playwright/test';
import { axeBlocking, signIn } from './helpers.ts';

// WP-823 archive and restore against the WP-008 mock API, whose in-memory world lasts for the run:
// the journey creates its own mapping with a per-run code, so a rerun does not collide.
const RUN = Date.now().toString(36).slice(-5).toUpperCase();

test('REQ-WEB-014 REQ-WEB-007 WP-823 AC5 archive and restore a mapping; axe finds no serious issue', async ({
  page,
}) => {
  test.slow();
  const code = `ARC-${RUN}`;
  await signIn(page, '/t/acme/config/mappings');
  await page.getByRole('button', { name: 'New mapping' }).click();
  const create = page.getByRole('dialog', { name: 'New mapping' });
  await create.getByLabel('Code').fill(code);
  await create.getByLabel('Name').fill('Archive journey mapping');
  await create.getByLabel('From editype').selectOption('X12');
  await create.getByLabel('From message type').fill('850');
  await create.getByLabel('To message type').fill('acme_order_v1');
  await create.getByRole('button', { name: 'Create draft' }).click();
  await page.waitForURL(/\/config\/mappings\/[0-9a-f-]{36}$/);

  await page.goto(`/t/acme/config/mappings?search=${code}`);
  const row = page.getByRole('row').filter({ hasText: code });
  await row.getByRole('button', { name: `Archive ${code}` }).click();
  const dialog = page.getByRole('dialog', { name: `Archive ${code}` });
  await expect(dialog.getByText('Nothing refers to it.')).toBeVisible();
  await axeBlocking(page, 'archive dialog');
  await dialog.getByRole('button', { name: `Archive ${code}` }).click();
  await expect(dialog).toBeHidden();
  await expect(row).toHaveCount(0);

  // The checkbox follows the URL, so it turns on once the navigation lands.
  const toggle = page.getByRole('checkbox', { name: 'Show archived' });
  await toggle.click();
  await expect(page).toHaveURL(/[?&]archived=1/);
  await expect(toggle).toBeChecked();
  await expect(row).toContainText('Archived');
  await axeBlocking(page, 'mappings with archived items');
  await row.getByRole('button', { name: `Restore ${code}` }).click();
  await expect(row.getByRole('button', { name: `Archive ${code}` })).toBeVisible();
  await expect(row).not.toContainText('Archived');

  await toggle.click();
  await expect(page).not.toHaveURL(/archived=/);
  await expect(toggle).not.toBeChecked();
  await expect(row).toBeVisible();
});

test('REQ-WEB-014 WP-823 AC1 a mapping a rule uses lists the rule and cannot be archived', async ({
  page,
}) => {
  // FIXTURE_IDS.mapping[0]: ORDERS-850, which the seeded translation rules name.
  await signIn(page, '/t/acme/config/mappings?search=ORDERS-850');
  const row = page.getByRole('row').filter({ hasText: 'ORDERS-850' }).first();
  await row.getByRole('button', { name: 'Archive ORDERS-850' }).click();
  const dialog = page.getByRole('dialog', { name: 'Archive ORDERS-850' });
  await expect(dialog.getByRole('link', { name: /^Translation rule/ }).first()).toBeVisible();
  await expect(dialog.getByRole('button', { name: 'Archive ORDERS-850' })).toBeDisabled();
  await axeBlocking(page, 'archive dialog with usages');
});
