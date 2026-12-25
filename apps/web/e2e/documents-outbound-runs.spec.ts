import { expect, test } from '@playwright/test';
import { axeViolations, expectNameContainsText, labelInNameViolations, signIn } from './helpers.ts';

// The mock API's fixtures are dated 2026-12-21, so every URL carries an explicit window.
const WINDOW = 'from=2026-12-21T00%3A00%3A00Z&to=2026-12-21T23%3A59%3A59Z';

const LISTS = [
  {
    path: 'documents',
    table: 'Documents',
    filter: { label: 'Status', value: 'SUPERSEDED', param: /status=SUPERSEDED/ },
    rowsBefore: 4,
    rowsAfter: 1,
  },
  {
    path: 'outbound',
    table: 'Outbound files',
    filter: { label: 'Ack state', value: 'ACCEPTED', param: /ackState=ACCEPTED/ },
    rowsBefore: 4, // WP-507b added a sent file the partner rejected
    rowsAfter: 1,
  },
  {
    path: 'runs',
    table: 'Runs',
    filter: { label: 'Status', value: 'ERROR', param: /status=ERROR/ },
    rowsBefore: undefined, // runs started by other tests add rows
    rowsAfter: 1,
  },
] as const;

for (const list of LISTS) {
  test(`REQ-WEB-005 ${list.table} renders from the mock API and its URL filter restores the rows`, async ({
    page,
    context,
  }) => {
    await signIn(page, `/t/acme/${list.path}?${WINDOW}`);
    const table = page.getByRole('table', { name: list.table, exact: true });
    const rows = table.getByRole('row');
    if (list.rowsBefore !== undefined) await expect(rows).toHaveCount(list.rowsBefore + 1);
    else await expect(rows.nth(1)).toBeVisible();
    await expect(page.getByRole('button', { name: 'Next page' })).toBeDisabled();
    await page.getByLabel(list.filter.label, { exact: true }).selectOption(list.filter.value);
    await page.getByRole('button', { name: 'Apply filters' }).click();
    await expect(page).toHaveURL(list.filter.param);
    await expect(rows).toHaveCount(list.rowsAfter + 1);
    await expect(rows.nth(1)).not.toHaveText('No results');
    const seen = await rows.allTextContents();
    const second = await context.newPage();
    await second.goto(page.url());
    const again = second.getByRole('table', { name: list.table, exact: true }).getByRole('row');
    await expect(again).toHaveText(seen);
  });
}

test('REQ-WEB-004 a viewer sees no action controls on Documents, Outbound and Runs', async ({
  page,
}) => {
  // In the mock API, Ada is an admin of acme and a viewer of globex (the mock serves acme's data).
  const actions = /Download|Retry|Resend|Discard|Run route now/;
  await signIn(page, `/t/globex/documents?${WINDOW}`);
  await page.getByRole('table', { name: 'Documents' }).getByRole('row').nth(1).waitFor();
  await expect(page.getByRole('button', { name: actions })).toHaveCount(0);
  await page
    .getByRole('button', { name: /^Details for/ })
    .first()
    .click();
  const details = page.getByRole('region', { name: 'Document details' });
  await expect(details.getByRole('tab', { name: 'Output' })).toBeVisible();
  await expect(details.getByRole('tab', { name: /Tree|Raw/ })).toHaveCount(0);
  for (const path of ['outbound', 'runs']) {
    await page.goto(`/t/globex/${path}?${WINDOW}`);
    await page.getByRole('table').getByRole('row').nth(1).waitFor();
    await expect(page.getByRole('button', { name: actions })).toHaveCount(0);
  }
  await page.goto(`/t/acme/documents?${WINDOW}`);
  await expect(page.getByRole('button', { name: /^Retry / }).first()).toBeVisible();
  await expect(page.getByRole('button', { name: /^Discard / }).first()).toBeVisible();
  await page
    .getByRole('button', { name: /^Details for/ })
    .first()
    .click();
  await expect(page.getByRole('tab', { name: 'Tree' })).toBeVisible();
  await expect(page.getByRole('tab', { name: 'Raw' })).toBeVisible();
  await page.goto(`/t/acme/outbound?${WINDOW}`);
  await expect(
    page.getByRole('button', { name: 'Resend GLOBEX-000000017.edi', exact: true }),
  ).toBeVisible();
  await page.goto(`/t/acme/runs?${WINDOW}`);
  await expect(page.getByRole('button', { name: 'Run route now' })).toBeVisible();
});

test('REQ-API-009 run route now by keyboard shows the run and its counts once it ends', async ({
  page,
}) => {
  await signIn(page, `/t/acme/runs?${WINDOW}`);
  const route = page.getByLabel('Route', { exact: true });
  await expect(route.getByRole('option', { name: /GLOBEX-ORDERS/ })).toBeAttached();
  await route.focus();
  await route.selectOption({ label: 'GLOBEX-ORDERS · Globex orders' });
  await page.keyboard.press('Tab');
  await expect(page.getByRole('button', { name: 'Run route now' })).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(
    page
      .getByRole('status')
      .filter({ hasText: /Run route now started run .* \(MANUAL, RUNNING\)/ }),
  ).toBeVisible();
  await expect(
    page.getByRole('status').filter({ hasText: /ended OK: 0 pending, 1 ok, 0 error/ }),
  ).toBeVisible({ timeout: 15_000 });
  // admin.spec.ts's bundle import leaves a MANUAL run without a route in the run-long mock world.
  await expect(
    page
      .getByRole('table', { name: 'Runs' })
      .getByRole('row')
      .filter({ hasText: 'MANUAL' })
      .filter({ hasText: 'GLOBEX-ORDERS' }),
  ).toContainText('OK');
});

test('section 14 Outbound resend to another channel and Documents views by keyboard', async ({
  page,
}) => {
  await signIn(page, `/t/acme/outbound?${WINDOW}`);
  // The first outbound file has no channel yet, so AS2-OUT is offered; GLOBEX-000000017.edi
  // already went out on AS2-OUT, the only outbound channel, so its list is empty.
  await page
    .getByRole('button', { name: /^Resend to… another channel: / })
    .first()
    .focus();
  await page.keyboard.press('Enter');
  const dialog = page.getByRole('dialog');
  const channel = dialog.getByLabel('Channel');
  await expect(channel.getByRole('option', { name: /AS2-OUT/ })).toBeAttached();
  await expect(channel.getByRole('option')).toHaveCount(2); // the placeholder and AS2-OUT
  await channel.selectOption({ label: 'AS2-OUT · Globex AS2' });
  await dialog.getByRole('button', { name: 'Resend' }).focus();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('status').filter({ hasText: /Resend started run/ })).toBeVisible();

  await page.goto(`/t/acme/documents?${WINDOW}`);
  await page
    .getByRole('button', { name: /^Details for/ })
    .first()
    .focus();
  await page.keyboard.press('Enter');
  const output = page.getByRole('tab', { name: 'Output' });
  await output.focus();
  await page.keyboard.press('ArrowRight');
  await expect(page.getByRole('tab', { name: 'Tree' })).toBeFocused();
  await expect(page.getByRole('tabpanel')).toContainText('segments');
  await page.keyboard.press('ArrowRight');
  await expect(page.getByRole('tab', { name: 'Raw' })).toBeFocused();
  await expect(page.getByRole('button', { name: 'Download raw bytes' })).toBeVisible();
});

for (const scheme of ['light', 'dark'] as const) {
  test(`REQ-WEB-007 Documents, Outbound and Runs pass axe in the ${scheme} theme`, async ({
    page,
  }) => {
    await page.emulateMedia({ colorScheme: scheme });
    await signIn(page, `/t/acme/documents?${WINDOW}`);
    const found: string[] = [];
    for (const path of ['documents', 'outbound', 'runs']) {
      await page.goto(`/t/acme/${path}?${WINDOW}`);
      await page.getByRole('table').getByRole('row').nth(1).waitFor();
      found.push(...(await axeViolations(page, path)));
    }
    await page.goto(`/t/acme/documents?${WINDOW}`);
    await page
      .getByRole('button', { name: /^Details for/ })
      .first()
      .click();
    await page.getByRole('tab', { name: 'Tree' }).click();
    await page.getByRole('tabpanel').getByText('segments').waitFor();
    found.push(...(await axeViolations(page, 'documents details')));
    await page.goto(`/t/acme/outbound?${WINDOW}`);
    await page
      .getByRole('button', { name: /^Resend to… another channel: / })
      .first()
      .click();
    await page
      .getByRole('dialog')
      .getByRole('option', { name: /AS2-OUT/ })
      .waitFor({ state: 'attached' });
    found.push(...(await axeViolations(page, 'resend dialog', '[role="dialog"]')));
    expect(found).toEqual([]);
  });
}

for (const scheme of ['light', 'dark'] as const) {
  test(`REQ-WEB-007 SC 2.5.3 the outbound resend-to button's name contains its visible text in the ${scheme} theme`, async ({
    page,
  }) => {
    await page.emulateMedia({ colorScheme: scheme });
    // Ada is an Admin in acme, a role that may resend.
    await signIn(page, `/t/acme/outbound?${WINDOW}`);
    await page.getByRole('table').getByRole('row').nth(1).waitFor();
    const resendTo = page.getByRole('button', { name: /^Resend to… another channel: / }).first();
    await expectNameContainsText(resendTo);
    await expectNameContainsText(page.getByRole('button', { name: /^Resend (?!to)/ }).first());
    await expectNameContainsText(page.getByRole('link', { name: /^Open trace for / }).first());
    expect(await labelInNameViolations(page, 'outbound')).toEqual([]);
  });
}
