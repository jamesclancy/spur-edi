import { readFileSync } from 'node:fs';
import AxeBuilder from '@axe-core/playwright';
import { expect, type Page, test } from '@playwright/test';
import { signIn } from './helpers.ts';

// WP-523 Code lists against the WP-008 mock API, whose in-memory world lasts for the run: codes
// carry a per-run suffix so a rerun on the same server does not collide.
const RUN = Date.now().toString(36).slice(-5).toUpperCase();
const UOM = 'f5000000-0000-4000-8000-000000000001';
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

/** Variables of the console's GraphQL requests through /api/graphql, by operation name. */
function graphqlCalls(page: Page): { op: string; variables: Record<string, unknown> }[] {
  const seen: { op: string; variables: Record<string, unknown> }[] = [];
  page.on('request', (request) => {
    if (!request.url().endsWith('/api/graphql') || request.method() !== 'POST') return;
    const body = request.postDataJSON() as {
      operationName?: string;
      variables?: Record<string, unknown>;
    };
    seen.push({ op: body.operationName ?? '', variables: body.variables ?? {} });
  });
  return seen;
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

test('REQ-CL-001 AC4 a code list is created and edited end to end and the list shows it', async ({
  page,
}) => {
  await signIn(page, '/t/acme/config/code-lists');
  const code = `CL-${RUN}`;
  await page.getByRole('button', { name: 'New code list' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel(/^Code/).fill(code);
  await dialog.getByLabel(/^Name/).fill('E2E list');
  await dialog.getByRole('button', { name: 'Add columns' }).click();
  await dialog.getByLabel(/^Columns 1/).fill('partner');
  await dialog.getByRole('button', { name: 'Save' }).click();
  await expect(dialog).toBeHidden();
  const row = page.getByRole('row').filter({ hasText: code });
  await expect(row).toContainText('E2E list');
  await expect(row).toContainText('partner');

  await row.getByRole('link', { name: code }).click();
  await expect(page.getByRole('heading', { level: 1, name: `Code list ${code}` })).toBeVisible();
  for (const [key, value] of [
    ['EA', 'PCE'],
    ['KG', 'KGM'],
  ] as const) {
    await page.getByRole('button', { name: 'Add entry' }).click();
    const entry = page.getByRole('dialog');
    await entry.getByLabel(/^Key/).fill(key);
    await entry.getByLabel(/^partner/).fill(value);
    await entry.getByRole('button', { name: 'Save' }).click();
    await expect(entry).toBeHidden();
  }
  const table = page.getByRole('table', { name: `Entries of ${code}` });
  await expect(table.getByRole('row')).toHaveCount(3);
  await table.getByRole('button', { name: 'Edit entry KG' }).click();
  await page
    .getByRole('dialog')
    .getByLabel(/^partner/)
    .fill('KGS');
  await page.getByRole('dialog').getByRole('button', { name: 'Save' }).click();
  await expect(table.getByRole('row').filter({ hasText: 'KG' })).toContainText('KGS');
  await table.getByRole('button', { name: 'Remove entry EA' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Remove EA' }).click();
  await expect(table.getByRole('row')).toHaveCount(2);

  await page.getByLabel(/^Name/).fill('E2E list renamed');
  const saved = page.waitForResponse(
    (r) =>
      r.url().endsWith('/api/graphql') &&
      (r.request().postDataJSON() as { operationName?: string }).operationName === 'UpsertCodeList',
  );
  await page.getByRole('button', { name: 'Save' }).click();
  expect((await saved).ok()).toBe(true);
  await page.goto('/t/acme/config/code-lists');
  await expect(page.getByRole('row').filter({ hasText: code })).toContainText('E2E list renamed');
});

for (const mode of ['MERGE', 'REPLACE'] as const) {
  test(`REQ-CL-001 AC8 csv import in ${mode} mode uploads the file and imports the uploaded key`, async ({
    page,
  }) => {
    const uploads = await interceptUploads(page);
    const calls = graphqlCalls(page);
    await signIn(page, `/t/acme/config/code-lists/${UOM}`);
    const csv = `key,x12,edifact\r\nBX-${mode},BX,BX\r\n`;
    await page.getByLabel('CSV file').setInputFiles({
      name: 'uom.csv',
      mimeType: 'text/csv',
      buffer: Buffer.from(csv),
    });
    if (mode === 'REPLACE') await page.getByLabel('Replace all entries').check();
    await page.getByRole('button', { name: 'Upload and import' }).click();
    await expect(page.getByText(`Imported uom.csv (${mode.toLowerCase()})`)).toBeVisible();
    expect(uploads).toEqual([{ method: 'PUT', body: csv }]);
    const upload = calls.find((c) => c.op === 'CreateConfigUpload');
    expect(upload?.variables).toEqual({ purpose: 'CODE_LIST_CSV', filename: 'uom.csv' });
    const imported = calls.find((c) => c.op === 'ImportCodeListCsv');
    expect(imported?.variables).toMatchObject({ codeListId: UOM, mode });
    // The upload key createUpload returned, not one the console made up.
    expect(imported?.variables.uploadKey).toMatch(/CODE_LIST_CSV|code_list_csv/i);
  });
}

test('REQ-CL-001 code list csv export holds every entry', async ({ page }) => {
  await signIn(page, `/t/acme/config/code-lists/${UOM}`);
  const download = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Export CSV' }).click();
  const file = await download;
  expect(file.suggestedFilename()).toBe('UOM.csv');
  const lines = readFileSync(String(await file.path()), 'utf8').split('\r\n');
  expect(lines[0]).toBe('key,x12,edifact');
  // Exactly the mock's UOM entries: the header, one row per entry, and the final CRLF.
  expect(lines.slice(1)).toEqual(['EA,EA,PCE', 'KG,KG,KGM', 'LB,LB,LBR', '']);
});

test('REQ-WEB-004 AC10 AC12 a viewer sees code lists and a code list read-only', async ({
  page,
}) => {
  await signIn(page, '/t/globex/config/code-lists'); // Globex membership is Viewer
  await expect(page.getByRole('table', { name: 'Code lists' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'New code list' })).toHaveCount(0);
  // The mock API serves the first tenant's data whatever tenant a request names.
  await page.getByRole('link', { name: 'UOM' }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Code list UOM' })).toBeVisible();
  await expect(page.getByLabel(/^Name/)).toBeDisabled();
  await expect(
    page.getByRole('button', { name: /Save|Add entry|Edit entry|Remove entry|Export|import/ }),
  ).toHaveCount(0);
});

test('REQ-WEB-004 AC12 the code list item page shows not found for an unknown id', async ({
  page,
}) => {
  await signIn(page, `/t/acme/config/code-lists/${MISSING}`);
  await expect(page.getByRole('heading', { name: 'Code list not found' })).toBeVisible();
});

for (const scheme of ['light', 'dark'] as const) {
  test(`REQ-WEB-007 AC11 AC12 code list screens and forms pass axe in the ${scheme} theme`, async ({
    page,
  }) => {
    await page.emulateMedia({ colorScheme: scheme });
    await signIn(page, '/t/acme/config/code-lists');
    await axe(page, 'code lists');
    await page.getByRole('button', { name: 'New code list' }).click();
    await page.getByRole('dialog').getByRole('button', { name: 'Save' }).click();
    await expect(page.getByRole('dialog').getByRole('alert').first()).toBeVisible();
    await axe(page, 'code list form with errors');
    await page.keyboard.press('Escape');
    await page.goto(`/t/acme/config/code-lists/${UOM}`);
    await expect(page.getByRole('heading', { level: 1, name: 'Code list UOM' })).toBeVisible();
    await axe(page, 'code list item page');
    await page.getByRole('button', { name: 'Edit entry EA' }).click();
    await axe(page, 'entry form');
    await page.keyboard.press('Escape');
    await page.goto(`/t/globex/config/code-lists/${UOM}`);
    await axe(page, 'read-only code list');
    await page.goto(`/t/acme/config/code-lists/${MISSING}`);
    await axe(page, 'code list not found');
  });
}

test('REQ-WEB-007 AC11 the entry form is usable by keyboard with labelled fields and announced errors', async ({
  page,
}) => {
  await signIn(page, `/t/acme/config/code-lists/${UOM}`);
  await page.getByRole('button', { name: 'Add entry' }).focus();
  await page.keyboard.press('Enter');
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByLabel(/^Key/)).toBeFocused();
  await dialog.getByRole('button', { name: 'Save' }).focus();
  await page.keyboard.press('Enter');
  await expect(dialog.getByRole('alert').first()).toHaveText('Key is required');
  await expect(dialog.getByLabel(/^Key/)).toBeFocused();
  await page.keyboard.type('EA');
  await page.keyboard.press('Tab');
  await expect(dialog.getByLabel(/^x12/)).toBeFocused();
  await dialog.getByRole('button', { name: 'Save' }).focus();
  await page.keyboard.press('Enter');
  await expect(dialog.getByRole('alert').first()).toHaveText(
    'Another entry already has the key EA',
  );
  await expect(dialog.getByLabel(/^Key/)).toHaveAttribute('aria-invalid', 'true');
});
