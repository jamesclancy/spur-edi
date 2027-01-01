import { expect, type Page, type Request, test } from '@playwright/test';
import { archiveOf, fixtureMembers, nested, zip } from '../../test/edifact-zip-helpers.ts';
import { axeBlocking } from '../helpers.ts';
import { passPresignedRequests, signIn } from './stack-helpers.ts';

// WP-918 AC1 AC4 AC5 on the local stack: "New grammar" imports one message of a UN/EDIFACT
// directory zip in the browser, saves its code lists, opens the editor and parses an invented
// sample (REQ-WEB-011, REQ-GRM-011, REQ-CL-002), with axe on the dialog in both themes
// (REQ-WEB-007). The zip is built here from the shared parser's invented fixture texts, with the
// small message renamed to a type new in every run; no UNECE file or text is used (Q-1095, AC6).
// Tagged e2e-stack and edifact-import-journey.

const PAGE_TIMEOUT = 60_000;
/** Four letters from the clock, so each run imports a message type of its own. */
const RUN = Date.now()
  .toString(26)
  .slice(-4)
  .split('')
  .map((c) => String.fromCharCode(65 + Number.parseInt(c, 26)))
  .join('');
const TYPE = `ZZ${RUN}`;
const MESSAGE = `${TYPE}_D96A`;

/** The invented D.96A-style directory as one download zip, with ZZMINI renamed to TYPE. */
function directoryZip(): Buffer {
  const members = fixtureMembers('D96A', (_, text) => text.replaceAll('ZZMINI', TYPE));
  const renamed = Object.fromEntries(
    Object.entries(members).map(([name, bytes]) => [name.replace('ZZMINI', TYPE), bytes]),
  );
  return Buffer.from(zip(nested(renamed, archiveOf)));
}

/** One interchange holding one invented message for the imported grammar. */
const SAMPLE = [
  `UNB+UNOC:3+DEMOSENDER:ZZ+DEMORECEIVER:ZZ+261231:1200+IC${RUN}`,
  `UNH+1+${TYPE}:D:96A:UN`,
  'WGT+A:Demo widget+3+RED',
  'UNT+3+1',
  `UNZ+1+IC${RUN}`,
]
  .map((s) => `${s}'`)
  .join('');

async function axeBothThemes(page: Page, what: string): Promise<void> {
  for (const theme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme: theme });
    await expect
      .poll(() => page.evaluate(() => document.documentElement.classList.contains('dark')))
      .toBe(theme === 'dark');
    await axeBlocking(page, `${what} (${theme})`);
  }
}

test.describe.configure({ timeout: 360_000 });

test('WP-918 AC1 @e2e-stack @edifact-import-journey: import a directory message, save its code lists, parse a sample', async ({
  page,
}) => {
  await passPresignedRequests(page);
  await signIn(page, '/t/acme/config/grammars');

  const sent: Request[] = [];
  const record = (request: Request) => sent.push(request);
  await page.getByRole('button', { name: 'New grammar' }).click();
  const dialog = page.getByRole('dialog', { name: 'New grammar' });
  await expect(dialog).toBeVisible();
  page.on('request', record);
  await dialog.getByRole('radio', { name: 'Import a UN/EDIFACT directory' }).check();
  await dialog.getByLabel('UN/EDIFACT directory files').setInputFiles({
    name: 'directory.zip',
    mimeType: 'application/zip',
    buffer: directoryZip(),
  });
  const messages = dialog.getByRole('group', { name: 'Message type' });
  await expect(messages).toBeVisible({ timeout: PAGE_TIMEOUT });
  await dialog.getByRole('searchbox', { name: 'Search messages' }).fill(TYPE);
  await axeBothThemes(page, 'new grammar dialog, EDIFACT message picker');
  // The keyboard picks the message and saves (REQ-WEB-007).
  await messages.getByRole('radio', { name: new RegExp(`^${TYPE}`) }).focus();
  await page.keyboard.press('Space');
  await dialog.getByRole('button', { name: 'Create draft' }).focus();
  await page.keyboard.press('Enter');
  await expect(dialog.getByText(`Draft saved: edifact ${MESSAGE} v1.`)).toBeVisible({
    timeout: PAGE_TIMEOUT,
  });

  // The code lists: on a stack that already has them from an earlier run, replace them.
  await dialog.getByRole('button', { name: 'Also save 4 code lists' }).click();
  const results = dialog.getByRole('list', { name: 'Code list results' });
  const choose = dialog.getByRole('button', { name: 'Save code lists' });
  await expect(results.or(choose)).toBeVisible({ timeout: PAGE_TIMEOUT });
  if (await choose.isVisible()) {
    for (const radio of await dialog
      .getByRole('radio', { name: 'Replace it with the imported list' })
      .all())
      await radio.check();
    await choose.click();
  }
  await expect(results.getByRole('listitem')).toHaveCount(4, { timeout: PAGE_TIMEOUT });
  await expect(results).not.toContainText('failed');
  await dialog.getByRole('button', { name: 'Open the draft' }).click();
  await expect(page).toHaveURL(/\/config\/grammars\/[0-9a-f-]{36}$/, { timeout: PAGE_TIMEOUT });
  await expect(page.getByText(`edifact · ${MESSAGE} v1 · draft`)).toBeVisible({
    timeout: PAGE_TIMEOUT,
  });
  page.off('request', record);

  // AC5: the zip and its members never left the browser. The only writes are the grammar draft
  // and the code lists of the chosen message.
  const posts = sent.filter((r) => r.method() !== 'GET');
  const operations = posts.map((r) => {
    expect(new URL(r.url()).pathname).toBe('/api/graphql');
    return (r.postDataJSON() as { operationName: string; query: string }).operationName;
  });
  const writes = posts
    .filter((r) => /^\s*mutation/.test((r.postDataJSON() as { query: string }).query))
    .map((r) => (r.postDataJSON() as { operationName: string }).operationName);
  expect(new Set(writes)).toEqual(new Set(['SaveGrammarDraft', 'UpsertCodeList']));
  expect(operations.filter((o) => o === 'SaveGrammarDraft')).toHaveLength(1);
  for (const request of sent) {
    const body = request.postData() ?? '';
    for (const leak of ['PK\u0003\u0004', 'directory.zip', 'TRSD', 'ZZTEST_D96A'])
      expect(body).not.toContain(leak);
  }
  expect(sent.some((r) => /X-Amz-Signature=/.test(r.url()))).toBe(false);

  // Parse the invented sample with the imported draft and its code lists.
  await page.getByLabel('Sample file').setInputFiles({
    name: 'widget.edi',
    mimeType: 'application/octet-stream',
    buffer: Buffer.from(SAMPLE),
  });
  await page.getByRole('button', { name: 'Upload and parse' }).click();
  await expect(page.getByText('Parsed: 1 document, 0 issues.')).toBeVisible({
    timeout: PAGE_TIMEOUT,
  });
});
