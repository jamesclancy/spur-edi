import AxeBuilder from '@axe-core/playwright';
import { expect, type Page, test } from '@playwright/test';
import { signIn } from './helpers.ts';

// WP-523 Counters and state and the partner and channel item pages against the WP-008 mock API.
// Mock fixture ids (packages/graphql/src/mocks/fixtures.ts).
const GLOBEX = 'b1000000-0000-4000-8000-000000000002';
const AS2_OUT = 'c1000000-0000-4000-8000-000000000003';
const MISSING = '00000000-0000-4000-8000-000000000999';
const UNB = `ctl:edifact:unb:${GLOBEX}`;

async function axe(page: Page, where: string) {
  const result = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21aa', 'wcag22aa'])
    .analyze();
  const blocking = result.violations.filter(
    (v) => v.impact === 'serious' || v.impact === 'critical',
  );
  expect(blocking.map((v) => `${where}: ${v.id} ${v.help}`)).toEqual([]);
}

test('REQ-CNT-002 AC9 an admin resets a counter after typing its key', async ({ page }) => {
  await signIn(page, '/t/acme/config/counters');
  await page.getByLabel('Key prefix').fill('ctl:edifact');
  await page.getByRole('button', { name: 'Apply filters' }).click();
  await expect(page).toHaveURL(/prefix=ctl%3Aedifact/);
  const table = page.getByRole('table', { name: 'Counters' });
  await expect(table.getByRole('row')).toHaveCount(2);
  await table.getByRole('button', { name: `Reset ${UNB}` }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel('New value').fill('5');
  await dialog.getByRole('button', { name: 'Reset counter' }).click();
  await expect(dialog.getByRole('alert')).toHaveText('Type the counter key exactly to confirm');
  await dialog.getByLabel(`Type ${UNB} to confirm`).fill(UNB);
  await dialog.getByRole('button', { name: 'Reset counter' }).click();
  await expect(dialog).toBeHidden();
  await expect(table.getByRole('row').filter({ hasText: UNB })).toContainText('5');
});

test('REQ-WEB-004 REQ-CNT-002 Q-225 a viewer opens counters and state read-only', async ({
  page,
}) => {
  // Globex membership is Viewer; the mock API serves the first tenant's counters.
  await signIn(page, '/t/globex/');
  await page
    .getByRole('navigation', { name: 'Main' })
    .getByRole('link', { name: 'Counters and state' })
    .click();
  await expect(page).toHaveURL(/\/t\/globex\/config\/counters$/);
  await expect(page.getByRole('heading', { level: 1, name: 'Counters and state' })).toBeVisible();
  const table = page.getByRole('table', { name: 'Counters' });
  await expect(table.getByRole('row').filter({ hasText: UNB })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Not authorized' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: /Reset/ })).toHaveCount(0);
  await expect(table.getByRole('columnheader', { name: 'Actions' })).toHaveCount(0);
});

for (const scheme of ['light', 'dark'] as const) {
  test(`REQ-WEB-007 Q-225 counters pass axe for a viewer in the ${scheme} theme`, async ({
    page,
  }) => {
    await page.emulateMedia({ colorScheme: scheme });
    await signIn(page, '/t/globex/config/counters');
    await expect(page.getByRole('table', { name: 'Counters' })).toBeVisible();
    await axe(page, 'counters (viewer)');
  });
}

test('REQ-WEB-004 AC12 the partner and channel item pages open their item for an admin', async ({
  page,
}) => {
  await signIn(page, '/t/acme/config/partners');
  await page.getByRole('link', { name: 'GLOBEX', exact: true }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Partner GLOBEX' })).toBeVisible();
  await expect(page.getByLabel(/^Name/)).toBeEditable();
  await expect(page.getByRole('button', { name: 'Save' })).toBeVisible();
  await page.goto('/t/acme/config/channels');
  await page.getByRole('link', { name: 'AS2-OUT' }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Channel AS2-OUT' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Save' })).toBeVisible();
  await page.goto(`/t/acme/config/partners/${MISSING}`);
  await expect(page.getByRole('heading', { name: 'Partner not found' })).toBeVisible();
  await page.goto(`/t/acme/config/channels/${MISSING}`);
  await expect(page.getByRole('heading', { name: 'Channel not found' })).toBeVisible();
});

test('REQ-WEB-004 AC10 AC12 a viewer sees the partner and channel item pages read-only', async ({
  page,
}) => {
  // The mock API serves the first tenant's data whatever tenant a request names.
  await signIn(page, `/t/globex/config/partners/${GLOBEX}`);
  await expect(page.getByRole('heading', { level: 1, name: 'Partner GLOBEX' })).toBeVisible();
  await expect(page.getByLabel(/^Name/)).toBeDisabled();
  await expect(page.getByRole('button', { name: /^Save/ })).toHaveCount(0);
  await page.goto(`/t/globex/config/channels/${AS2_OUT}`);
  await expect(page.getByRole('heading', { level: 1, name: 'Channel AS2-OUT' })).toBeVisible();
  await expect(page.getByLabel(/^Name/)).toBeDisabled();
  await expect(page.getByRole('button', { name: /Save|Set secret|Test connection/ })).toHaveCount(
    0,
  );
});

for (const scheme of ['light', 'dark'] as const) {
  test(`REQ-WEB-007 AC11 AC12 counters, reset and item pages pass axe in the ${scheme} theme`, async ({
    page,
  }) => {
    await page.emulateMedia({ colorScheme: scheme });
    await signIn(page, '/t/acme/config/counters');
    await axe(page, 'counters');
    await page
      .getByRole('button', { name: /^Reset / })
      .first()
      .click();
    await page.getByRole('dialog').getByRole('button', { name: 'Reset counter' }).click();
    await expect(page.getByRole('dialog').getByRole('alert')).toBeVisible();
    await axe(page, 'reset with errors');
    await page.keyboard.press('Escape');
    for (const path of [
      `/t/acme/config/partners/${GLOBEX}`,
      `/t/acme/config/channels/${AS2_OUT}`,
      `/t/globex/config/partners/${GLOBEX}`,
      `/t/globex/config/channels/${AS2_OUT}`,
      `/t/acme/config/partners/${MISSING}`,
      `/t/acme/config/channels/${MISSING}`,
    ]) {
      await page.goto(path);
      await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
      await axe(page, path);
    }
  });
}

test('REQ-WEB-007 AC11 the reset form is usable by keyboard with labelled fields and announced errors', async ({
  page,
}) => {
  await signIn(page, '/t/acme/config/counters');
  await page.getByRole('button', { name: `Reset ${UNB}` }).focus();
  await page.keyboard.press('Enter');
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByLabel('New value')).toBeFocused();
  await page.keyboard.press('Tab');
  const confirm = dialog.getByLabel(`Type ${UNB} to confirm`);
  await expect(confirm).toBeFocused();
  await page.keyboard.type('wrong');
  await page.keyboard.press('Enter');
  await expect(dialog.getByRole('alert')).toHaveText('Type the counter key exactly to confirm');
  await expect(confirm).toBeFocused();
  await expect(confirm).toHaveAttribute('aria-invalid', 'true');
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
});
