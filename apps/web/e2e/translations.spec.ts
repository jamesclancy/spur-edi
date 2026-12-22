import AxeBuilder from '@axe-core/playwright';
import { expect, type Page, test } from '@playwright/test';
import { signIn } from './helpers.ts';

// WP-515 Translations against the WP-008 mock API, whose in-memory world lasts for the run: names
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

test('REQ-WEB-004 translation rules are created and edited end to end and the list shows the result', async ({
  page,
}) => {
  await signIn(page, '/t/acme/config/translations');
  const messageType = `M${RUN}`;
  await page.getByRole('button', { name: 'New rule' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel(/^From editype/).selectOption('X12');
  await dialog.getByLabel(/^From message type/).fill(messageType);
  await dialog.getByLabel(/^To partner/).selectOption('GLOBEX');
  await dialog.getByLabel(/^Mapping/).selectOption('ORDERS-850');
  await dialog.getByRole('button', { name: 'Save' }).click();
  await expect(dialog).toBeHidden();
  const row = page.getByRole('row').filter({ hasText: `X12 ${messageType}` });
  await expect(row).toContainText('to GLOBEX');
  await expect(row).toContainText('Current');

  await row.getByRole('button', { name: /^Edit / }).click();
  await expect(page.getByRole('dialog').getByLabel(/^From message type/)).toHaveValue(messageType);
  await page
    .getByRole('dialog')
    .getByLabel(/^Priority/)
    .fill('7');
  await page.getByRole('dialog').getByRole('button', { name: 'Save' }).click();
  await expect(page.getByRole('dialog')).toBeHidden();
  await expect(page.getByRole('row').filter({ hasText: `X12 ${messageType}` })).toContainText('7');
});

test('REQ-PRT-011 a rule that ties another shows AMBIGUOUS_TRANSLATION on the priority field', async ({
  page,
}) => {
  await signIn(page, '/t/acme/config/translations');
  await page.getByRole('button', { name: 'New rule' }).click();
  const dialog = page.getByRole('dialog');
  // The fixture already has an EDIFACT ORDERS rule for any partner at priority 0.
  await dialog.getByLabel(/^From editype/).selectOption('EDIFACT');
  await dialog.getByLabel(/^From message type/).fill('ORDERS');
  await dialog.getByLabel(/^Mapping/).selectOption('ORDERS-850');
  await dialog.getByRole('button', { name: 'Save' }).click();
  await expect(dialog.getByRole('alert')).toContainText('matches the same inputs');
  await expect(dialog.getByLabel(/^Priority/)).toHaveAttribute('aria-invalid', 'true');
  await expect(dialog.getByLabel(/^Priority/)).toBeFocused();
});

test('REQ-PRT-011 tester shows the winning rule and every candidate with its score', async ({
  page,
}) => {
  await signIn(page, '/t/acme/config/translations');
  const tester = page.getByRole('form', { name: 'Which rule fires' });
  await tester.getByLabel(/^From editype/).selectOption('EDIFACT');
  await tester.getByLabel(/^From message type/).fill('ORDERS');
  await tester.getByLabel(/^From partner/).selectOption('GLOBEX');
  await tester.getByRole('button', { name: 'Find rule' }).click();
  await expect(page.getByText(/^Winning rule: EDIFACT ORDERS, from GLOBEX/)).toBeVisible();
  const candidates = page.getByRole('table', { name: 'Candidates' });
  await expect(candidates.getByRole('row')).toHaveCount(3);
  await expect(candidates.getByRole('row').filter({ hasText: 'Winner' })).toContainText(
    'from GLOBEX',
  );
});

test('REQ-WEB-004 a viewer sees Translations read-only', async ({ page }) => {
  await signIn(page, '/t/globex/config/translations'); // Globex membership is Viewer
  await expect(page.getByRole('table', { name: 'Translation rules' })).toBeVisible();
  await expect(page.getByRole('button', { name: /New rule|Find rule/ })).toHaveCount(0);
});

test('REQ-WEB-004 the rule item page opens its rule and shows not found for an unknown id', async ({
  page,
}) => {
  await signIn(page, '/t/acme/config/translations');
  await page.getByRole('link', { name: 'EDIFACT ORDERS' }).first().click();
  await expect(
    page.getByRole('heading', { name: 'Translation rule EDIFACT ORDERS' }),
  ).toBeVisible();
  await expect(page.getByLabel(/^Mapping/)).toHaveValue('ORDERS-850');
  await page.goto(`/t/acme/config/translations/${MISSING}`);
  await expect(page.getByRole('heading', { name: 'Translation rule not found' })).toBeVisible();
});

for (const scheme of ['light', 'dark'] as const) {
  test(`REQ-WEB-007 the translations screen, rule form, tester and item page pass axe in the ${scheme} theme`, async ({
    page,
  }) => {
    await page.emulateMedia({ colorScheme: scheme });
    await signIn(page, '/t/acme/config/translations');
    await axe(page, 'translations');
    const tester = page.getByRole('form', { name: 'Which rule fires' });
    await tester.getByLabel(/^From editype/).selectOption('EDIFACT');
    await tester.getByLabel(/^From message type/).fill('ORDERS');
    await tester.getByRole('button', { name: 'Find rule' }).click();
    await expect(page.getByRole('table', { name: 'Candidates' })).toBeVisible();
    await axe(page, 'rule tester result');
    await page.getByRole('button', { name: 'New rule' }).click();
    await page.getByRole('dialog').getByRole('button', { name: 'Save' }).click();
    await expect(page.getByRole('dialog').getByRole('alert').first()).toBeVisible();
    await axe(page, 'rule form with errors');
    await page.keyboard.press('Escape');
    await page.getByRole('link', { name: 'EDIFACT ORDERS' }).first().click();
    await expect(page.getByRole('heading', { name: /^Translation rule/ })).toBeVisible();
    await axe(page, 'rule item page');
    await page.goto(`/t/acme/config/translations/${MISSING}`);
    await axe(page, 'rule not found');
  });
}

test('REQ-WEB-007 the rule form is usable by keyboard with labelled fields and announced errors', async ({
  page,
}) => {
  await signIn(page, '/t/acme/config/translations');
  await page.getByRole('button', { name: 'New rule' }).focus();
  await page.keyboard.press('Enter');
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByLabel(/^From editype/)).toBeFocused();
  await dialog.getByRole('button', { name: 'Save' }).focus();
  await page.keyboard.press('Enter');
  await expect(dialog.getByRole('alert').first()).toHaveText('From editype is required');
  await expect(dialog.getByLabel(/^From editype/)).toBeFocused();
  await expect(dialog.getByLabel(/^From editype/)).toHaveAttribute('aria-invalid', 'true');
  await page.keyboard.press('Tab');
  await expect(dialog.getByLabel(/^From message type/)).toBeFocused();
});
