import { randomUUID } from 'node:crypto';
import { rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';
import { axeBlocking } from '../helpers.ts';
import { eventually, signIn, signInAs } from './stack-helpers.ts';

// WP-808 AC4 on the local stack (REQ-SEC-015): an admin invites a person who has signed in once
// as an Operator scoped to RetailCo. That operator sees only RetailCo's documents in Documents and
// retries one of them; their navigation lists only the scoped screens, a hidden config path shows
// the not-authorized page (AC3), and axe finds no serious issue (REQ-WEB-007). Tagged e2e-stack.

const RUN = Date.now().toString(36).toUpperCase();
const DEMO_DIR = process.env.E2E_DEMO_DIR ?? '';

/**
 * An ORDERS D96A from RetailCo to Acme (the dev seed's GLNs, as DEMO_SAMPLE_ORDERS in packages/db)
 * whose quantity is not a number, so the document fails at parse (FIELD_INVALID) as a RetailCo
 * document in error that can be retried. It fails before its business reference is read, so the
 * list names it by message type only. The interchange number carries the run, so the duplicate
 * check never refuses it.
 */
const FAILING_ORDER =
  `UNB+UNOC:3+4000000000002:14+4000000000001:14+261230:0930+S${RUN}'` +
  `UNH+1+ORDERS:D:96A:UN'BGM+220+PO-${RUN}+9'DTM+137:20261230:102'` +
  "NAD+BY+4000000000002::9'NAD+SU+4000000000001::9'" +
  "LIN+1++ITEM-0001:EN'QTY+21:many'" +
  `UNS+S'UNT+9+1'UNZ+1+S${RUN}'\n`;

/** Drops a file into the demo route's inbound folder, as a partner would. */
async function drop(name: string, content: string) {
  expect(DEMO_DIR, 'E2E_DEMO_DIR names the demo folder').not.toBe('');
  const tmp = join(DEMO_DIR, `.${name}.part`);
  await writeFile(tmp, content);
  await rename(tmp, join(DEMO_DIR, 'inbound', name));
}

test('WP-808 AC4 @e2e-stack a scoped operator sees only their partner documents and retries one', async ({
  browser,
}) => {
  const id = randomUUID();
  const email = `scoped-${id.slice(0, 8)}@spur.local`;
  const person = { sub: id, email, name: `Scoped Operator ${RUN}` };
  const filename = `scoped-${RUN}.edi`;
  const admin = await browser.newContext();
  const operator = await browser.newContext();
  try {
    // The person signs in once, so the invite adds the membership at once (CR-089).
    const page = await operator.newPage();
    await signInAs(page, '/', person);

    const adminPage = await admin.newPage();
    await signIn(adminPage, '/t/acme/admin/users');
    const form = adminPage.getByRole('form', { name: 'Invite a user' });
    await form.getByLabel('Email').fill(email);
    await form.getByLabel('Role').selectOption('OPERATOR');
    await form.getByLabel('Search partners').fill('RETAILCO');
    await form.getByRole('button', { name: 'Add partner RetailCo (RETAILCO)' }).click();
    await expect(form.getByLabel('Role').locator('option[value="ADMIN"]')).toBeDisabled();
    await form.getByRole('button', { name: 'Invite' }).click();
    await expect(form.getByRole('status')).toContainText(`${email} is now Operator`);
    const members = adminPage.getByRole('table', { name: 'Members' });
    const row = members.getByRole('row', { name: new RegExp(email) });
    await expect(row).toContainText('Scoped');
    await expect(row).toContainText('RetailCo (RETAILCO)');
    await axeBlocking(adminPage, 'users screen with a scoped member');

    // Created times are whole seconds from the worker's clock; allow for that and some skew.
    const dropped = Date.now() - 5_000;
    await drop(filename, FAILING_ORDER);
    // The admin sees the received file; received files carry no partner, so the scoped
    // operator never does (Q-1047, Q-1048).
    await eventually(adminPage, '/t/acme/inbound', async () => {
      await expect(adminPage.getByRole('row').filter({ hasText: filename })).toBeVisible({
        timeout: 5_000,
      });
    });

    await page.goto('/t/acme/documents');
    const nav = page.getByRole('navigation', { name: 'Main' });
    await expect(nav.getByRole('link')).toHaveText([
      'Dashboard',
      'Errors',
      'Inbound',
      'Documents',
      'Outbound',
      'Trace',
      'Partners',
    ]);
    const documents = page.getByRole('table', { name: 'Documents' });
    // The newest document in error, newest first, is the one this run dropped.
    const newest = documents.locator('tbody tr').first();
    const errors = '/t/acme/documents?status=ERROR&messageType=ORDERS_D96A';
    await eventually(page, errors, async () => {
      const at = await newest.locator('time').getAttribute('datetime', { timeout: 5_000 });
      expect(Date.parse(at ?? '')).toBeGreaterThanOrEqual(dropped);
    });
    await expect(newest).toContainText('RETAILCO');
    await expect(newest).toContainText('ERROR');
    await page.goto('/t/acme/documents');
    // The list loads in the browser: wait for its rows before reading them.
    const partnerCells = documents.locator('tbody tr td:nth-child(5)');
    await expect(partnerCells.first()).toHaveText('RETAILCO');
    // Every document listed is RetailCo's: the Partner column (the fifth, after Created, Direction,
    // Message type and Reference) names RetailCo as sender or receiver.
    const partners = await partnerCells.allTextContents();
    expect(partners.length).toBeGreaterThan(0);
    for (const code of partners) expect(code).toBe('RETAILCO');
    await axeBlocking(page, 'documents screen of a scoped operator');
    await page.goto(errors);
    await newest.getByRole('button', { name: /^Retry / }).click();
    await expect(page.getByRole('status').filter({ hasText: 'Retry started run' })).toBeVisible();

    await page.goto('/t/acme/inbound');
    await expect(page.getByRole('heading', { level: 1, name: 'Inbound' })).toBeVisible();
    await expect(page.getByRole('row').filter({ hasText: filename })).toHaveCount(0);

    // AC3: a hidden config path shows the not-authorized page.
    await page.goto('/t/acme/config/channels');
    await expect(page.getByRole('heading', { name: 'Not authorized' })).toBeVisible();
    await axeBlocking(page, 'not-authorized page of a scoped operator');
  } finally {
    await admin.close();
    await operator.close();
  }
});
