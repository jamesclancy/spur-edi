import { readFile } from 'node:fs/promises';
import { expect, type Request, test } from '@playwright/test';
import { axeBlocking } from '../helpers.ts';
import { passPresignedRequests, signIn } from './stack-helpers.ts';

// WP-825 AC5 on the local stack: the grammar list's "New grammar" action imports an invented X12
// template in the browser, the editor edits and saves the draft, parses an invented sample and
// publishes it, and axe finds no serious issue on the dialog or the editor (REQ-WEB-011,
// REQ-GRM-020, REQ-WEB-007). The template is the WP-114 fixture `valid-minimal` (the fictional ZZ2
// set; ADR-012, Q-007) under a message type new in every run. Tagged e2e-stack and
// x12-import-journey.

const RUN = Date.now().toString(36).toUpperCase();
const TYPE = `ZZ_E2E_NOTICE_${RUN}`;
const PAGE_TIMEOUT = 60_000;
const TEMPLATE = new URL(
  '../../../../packages/test-fixtures/x12-templates/valid-minimal/input.json',
  import.meta.url,
);

/** A fixed-width ISA segment for the fictional partners DEMOSENDER and DEMORECEIVER. */
const isa = (): string => {
  const values = [
    '00',
    ''.padEnd(10),
    '00',
    ''.padEnd(10),
    'ZZ',
    'DEMOSENDER'.padEnd(15),
    'ZZ',
    'DEMORECEIVER'.padEnd(15),
    '261231',
    '1200',
    '^',
    '00501',
    '000000001',
    '0',
    'T',
    ':',
  ];
  return `ISA*${values.join('*')}~`;
};

/** One interchange holding one notice of the invented ZZ2 set (segment ZNT). */
const SAMPLE = `${isa()}${[
  'GS*ZZ*DEMOAPP*PARTNERAPP*20261231*1200*1*X*005010',
  'ST*ZZ2*0001',
  `ZNT*Invented notice ${RUN}`,
  'SE*3*0001',
  'GE*1*1',
  'IEA*1*000000001',
]
  .map((s) => `${s}~`)
  .join('')}`;

test.describe.configure({ timeout: 360_000 });

test('section 17 @e2e-stack @x12-import-journey: import, edit, parse a sample and publish', async ({
  page,
}) => {
  const template = JSON.parse(await readFile(TEMPLATE, 'utf8')) as Record<string, unknown>;
  template.messageType = TYPE;
  const templateText = `${JSON.stringify(template, null, 2)}\n`;

  await passPresignedRequests(page);
  await signIn(page, '/t/acme/config/grammars');

  // Import: everything the page sends from opening the dialog to the editor is recorded.
  const sent: Request[] = [];
  const record = (request: Request) => sent.push(request);
  await page.getByRole('button', { name: 'New grammar' }).click();
  const dialog = page.getByRole('dialog', { name: 'New grammar' });
  await expect(dialog).toBeVisible();
  page.on('request', record);
  await dialog.getByRole('radio', { name: 'Import an X12 template' }).check();
  await dialog.getByLabel('X12 template (JSON)').setInputFiles({
    name: 'notice-template.json',
    mimeType: 'application/json',
    buffer: Buffer.from(templateText),
  });
  await expect(dialog.getByRole('status')).toContainText(`x12 ${TYPE} v1`);
  await axeBlocking(page, 'new grammar dialog');
  await dialog.getByRole('button', { name: 'Create draft' }).click();
  await expect(page).toHaveURL(/\/config\/grammars\/[0-9a-f-]{36}$/, { timeout: PAGE_TIMEOUT });
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible({ timeout: PAGE_TIMEOUT });
  page.off('request', record);

  // AC2: the file was not uploaded. The only write is saveGrammarDraft with the generated body,
  // which carries no template-only key such as `templateVersion`.
  const posts = sent.filter((r) => r.method() !== 'GET');
  const operations = posts.map((r) => {
    expect(new URL(r.url()).pathname).toBe('/api/graphql');
    return (r.postDataJSON() as { operationName: string }).operationName;
  });
  expect(operations.filter((o) => o === 'SaveGrammarDraft')).toHaveLength(1);
  expect(operations.filter((o) => /upload/i.test(o))).toEqual([]);
  expect(sent.some((r) => r.postData()?.includes('templateVersion'))).toBe(false);
  expect(sent.some((r) => /X-Amz-Signature=/.test(r.url()))).toBe(false);

  // Edit: a note typed above the first line, then saved.
  await expect(page.getByText(`x12 · ${TYPE} v1 · draft`)).toBeVisible();
  const editor = page.locator('.monaco-editor').first();
  await editor.waitFor({ timeout: PAGE_TIMEOUT });
  await editor.locator('.view-lines').click();
  await page.keyboard.press('ControlOrMeta+Home');
  await page.keyboard.insertText(`notes: "Edited in the e2e journey ${RUN}"\n`);
  await page.getByRole('button', { name: 'Save draft' }).click();
  await expect(page.getByText('Draft saved.')).toBeVisible();
  await axeBlocking(page, 'grammar editor after import');

  // Parse the invented sample with the saved draft.
  await page.getByLabel('Sample file').setInputFiles({
    name: 'notice.x12',
    mimeType: 'application/octet-stream',
    buffer: Buffer.from(SAMPLE),
  });
  await page.getByRole('button', { name: 'Upload and parse' }).click();
  await expect(page.getByText('Parsed: 1 document, 0 issues.')).toBeVisible({ timeout: 60_000 });

  // Publish.
  await page.getByRole('button', { name: 'Publish', exact: true }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Publish version 1' }).click();
  await expect(page.getByText(`x12 · ${TYPE} v1 · published`)).toBeVisible();
});
