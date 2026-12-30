import { readFile } from 'node:fs/promises';
import { expect, type Page, test } from '@playwright/test';
import { axeBlocking, signIn } from './helpers.ts';

// WP-512 admin screens against the WP-008 mock API (AC1 to AC6, AC9). Ada is Admin in acme and
// Viewer in globex; Otto is an Operator in acme. The mock world lasts for the run, so names carry
// a per-run suffix, and these tests never change Ada's own role.
const RUN = Date.now().toString(36).slice(-5).toUpperCase();
const OTTO = 'otto@acme.example';
const ADMIN_PATHS = [
  'admin/users',
  'admin/api-keys',
  'admin/bundles',
  'admin/audit',
  'admin/alert-rules',
  'admin/webhooks',
  'admin/sign-in',
] as const;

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

test('Q-072 AC1 an admin invites a signed-in user, sees the membership, and changes a role', async ({
  page,
}) => {
  await signIn(page, '/t/acme/admin/users');
  await expect(page.getByRole('heading', { level: 1, name: 'Users' })).toBeVisible();
  const table = page.getByRole('table', { name: 'Members' });
  await expect(table.getByRole('row').filter({ hasText: 'Ada Admin' })).toContainText('Admin');

  const invite = page.getByRole('form', { name: 'Invite a user' });
  // CR-089 (WP-804): an email nobody signed in with gets an invitation, not an error. The
  // console's invitation screens come with WP-805.
  await invite.getByLabel('Email').fill(`nobody-${RUN}@acme.example`);
  const invited = page.waitForResponse(
    (r) =>
      r.url().endsWith('/api/graphql') &&
      (r.request().postDataJSON() as { operationName?: string }).operationName === 'InviteUser',
  );
  await invite.getByRole('button', { name: 'Invite' }).click();
  expect((await invited).ok()).toBe(true);
  await expect(invite.getByRole('alert')).toHaveCount(0);

  await invite.getByLabel('Email').fill(OTTO);
  await invite.getByLabel('Role').selectOption('DEVELOPER');
  await invite.getByRole('button', { name: 'Invite' }).click();
  await expect(invite.getByRole('status')).toHaveText(`${OTTO} is now Developer`);
  const otto = table.getByRole('row').filter({ hasText: OTTO });
  await expect(otto.getByRole('cell').nth(2)).toHaveText('Developer');

  await otto.getByLabel(`New role for ${OTTO}`).selectOption('OPERATOR');
  await otto.getByRole('button', { name: `Change role for ${OTTO}` }).click();
  const dialog = page.getByRole('dialog', { name: `Change role for ${OTTO}` });
  await expect(dialog).toContainText('is Developer');
  await dialog.getByRole('button', { name: 'Change to Operator' }).click();
  await expect(dialog).toBeHidden();
  await expect(otto.getByRole('cell').nth(2)).toHaveText('Operator');
});

test('REQ-SEC-005 AC2 api key secret shown once, then gone from the page and storage', async ({
  page,
}) => {
  await signIn(page, '/t/acme/admin/api-keys');
  const name = `E2E key ${RUN}`;
  await page.getByRole('button', { name: 'Create API key' }).click();
  const form = page.getByRole('form', { name: 'Create API key' });
  await form.getByLabel('Name').fill(name);
  await form.getByLabel('Viewer').check();
  await form.getByRole('button', { name: 'Create key' }).click();
  const dialog = page.getByRole('dialog', { name: `API key ${name} created` });
  await expect(dialog).toContainText('It will not be shown again');
  const secret = await dialog.getByLabel('Secret').inputValue();
  expect(secret).toMatch(/^spur_[\w-]{20,}$/);
  await dialog.getByRole('button', { name: 'Done' }).click();
  await expect(dialog).toBeHidden();

  const row = page.getByRole('row').filter({ hasText: name });
  await expect(row).toContainText('viewer');
  await expect(row).toContainText('Active');
  expect(await page.content()).not.toContain(secret);
  const stored = await page.evaluate(() =>
    JSON.stringify([{ ...localStorage }, { ...sessionStorage }, document.cookie]),
  );
  expect(stored).not.toContain(secret);
  // A reload renders the list from the API again; the secret is nowhere in it.
  await page.reload();
  await expect(page.getByRole('row').filter({ hasText: name })).toBeVisible();
  expect(await page.content()).not.toContain(secret);

  await row.getByRole('button', { name: `Revoke ${name}` }).click();
  const revoke = page.getByRole('dialog', { name: `Revoke API key ${name}` });
  await revoke.getByRole('button', { name: 'Revoke key' }).click();
  await expect(revoke).toBeHidden();
  await expect(row).toContainText('Revoked');
  await expect(row.getByRole('button', { name: /Revoke/ })).toHaveCount(0);
});

test('REQ-API-009 AC3 bundle export with a scope calls exportConfig and lists the new bundle', async ({
  page,
}) => {
  const calls = graphqlCalls(page);
  await signIn(page, '/t/acme/admin/bundles');
  const table = page.getByRole('table', { name: 'Config bundles' });
  const before = await table.getByRole('link', { name: /Download version/ }).count();
  await page.getByLabel('Chosen entities').check();
  await page.getByRole('group', { name: 'Partners' }).getByLabel('GLOBEX', { exact: true }).check();
  await page.getByRole('button', { name: 'Export bundle' }).click();
  await expect(page.getByText(/^Exported bundle version \d+$/)).toBeVisible();
  const exported = calls.find((c) => c.op === 'ExportConfig');
  expect(exported?.variables).toEqual({
    scope: { partnerIds: ['b1000000-0000-4000-8000-000000000002'] },
  });
  await expect(table.getByRole('link', { name: /Download version/ })).toHaveCount(before + 1);
  const version = (await page.getByText(/^Exported bundle version \d+$/).textContent())?.match(
    /\d+$/,
  )?.[0];
  const link = table.getByRole('link', { name: `Download version ${version}` });
  await expect(link).toHaveAttribute(
    'href',
    /^\/t\/acme\/admin\/bundles\/[0-9a-f-]{36}\/download$/,
  );
  // Following the link presigns through the API and redirects to the payload store.
  const response = await page.request.get((await link.getAttribute('href')) as string, {
    maxRedirects: 0,
  });
  expect(response.status()).toBe(303);
  expect(response.headers().location).toMatch(/^https:\/\/payloads\.mock\.invalid\/.+\.zip/);
});

test('REQ-API-009 AC4 upload previews the diff, a stale apply asks for a new preview, apply runs', async ({
  page,
}) => {
  const uploads = await interceptUploads(page);
  const calls = graphqlCalls(page);
  // The first apply meets a configuration changed meanwhile; the mock run then ends at once.
  let applies = 0;
  await page.route('**/api/graphql', async (route) => {
    const body = route.request().postDataJSON() as { operationName?: string };
    if (body.operationName === 'ApplyConfigImport' && applies++ === 0) {
      await route.fulfill({
        json: {
          data: {
            applyConfigImport: {
              run: null,
              errors: [
                {
                  field: ['expectedDiffHash'],
                  code: 'CONFLICT',
                  message: 'The configuration changed since the preview; preview again',
                },
              ],
            },
          },
        },
      });
      return;
    }
    if (body.operationName === 'RunStatus') {
      const response = await route.fetch();
      const json = (await response.json()) as {
        data: { run: { status: string; endedAt: string | null } | null };
      };
      if (json.data.run) {
        json.data.run.status = 'OK';
        json.data.run.endedAt = new Date().toISOString();
      }
      await route.fulfill({ response, json });
      return;
    }
    await route.continue();
  });
  await signIn(page, '/t/acme/admin/bundles');
  await page.getByLabel('Bundle file').setInputFiles({
    name: 'bundle.zip',
    mimeType: 'application/zip',
    buffer: Buffer.from('PK\u0003\u0004e2e'),
  });
  await page.getByRole('button', { name: 'Upload and preview' }).click();
  const preview = page.getByRole('region', { name: 'Preview of bundle.zip' });
  await expect(preview.getByRole('region', { name: 'Partner' })).toContainText(
    'Partner: 1 create, 0 update, 0 delete',
  );
  expect(uploads).toEqual([{ method: 'PUT', body: 'PK\u0003\u0004e2e' }]);
  await preview.getByText('Create IMPORTED').click();
  await expect(preview.getByRole('region', { name: 'IMPORTED before and after' })).toContainText(
    'uploadKey',
  );
  const previewed = calls.filter((c) => c.op === 'PreviewConfigImport');
  expect(previewed).toHaveLength(1);
  const uploadKey = previewed[0]?.variables.uploadKey;

  await preview.getByRole('button', { name: 'Apply this diff' }).click();
  const alert = page.getByRole('alert').filter({ hasText: 'changed since this preview' });
  await expect(alert).toBeVisible();
  await alert.getByRole('button', { name: 'Preview again' }).click();
  await expect(alert).toBeHidden();
  expect(calls.filter((c) => c.op === 'PreviewConfigImport')).toHaveLength(2);
  await preview.getByRole('button', { name: 'Apply this diff' }).click();
  await expect(page.getByText(/^Import run [0-9a-f-]+ ended OK/)).toBeVisible();
  const applied = calls.filter((c) => c.op === 'ApplyConfigImport').map((c) => c.variables);
  expect(applied).toHaveLength(2);
  for (const v of applied) expect(v.uploadKey).toBe(uploadKey);
  // Both carry the diffHash of the preview shown at the time; the mock's hash is stable.
  expect(applied[0]?.expectedDiffHash).toMatch(/^[0-9a-f]{64}$/);
  expect(applied[1]?.expectedDiffHash).toBe(applied[0]?.expectedDiffHash);
  expect(calls.some((c) => c.op === 'RunStatus')).toBe(true);
});

test('REQ-WEB-005 REQ-SEC-008 AC5 audit filters live in the URL and export exactly the filtered events', async ({
  page,
}) => {
  await signIn(page, '/t/acme/admin/audit');
  const table = page.getByRole('table', { name: 'Audit events' });
  await expect(table.getByRole('row').nth(1)).toBeVisible();
  const filters = page.getByRole('form', { name: 'Audit filters' });
  await filters.getByLabel('Entity type').fill('partner');
  await filters.getByRole('button', { name: 'Apply filters' }).click();
  await expect(page).toHaveURL(/[?&]entityType=partner(&|$)/);
  const rows = table
    .getByRole('row')
    .filter({ has: page.getByRole('button', { name: /changes/ }) });
  await expect(rows.first()).toBeVisible();
  for (const text of await rows.allTextContents()) expect(text).toContain('partner');
  const shown = await rows.count();

  // A shared link restores the filters.
  await page.goto(page.url());
  await expect(filters.getByLabel('Entity type')).toHaveValue('partner');
  await expect(rows).toHaveCount(shown);

  const download = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Export JSON' }).click();
  const file = await download;
  expect(file.suggestedFilename()).toBe('audit-acme.json');
  const events = JSON.parse(await readFile((await file.path()) as string, 'utf8')) as {
    entityType: string;
  }[];
  expect(events).toHaveLength(shown);
  expect(events.every((e) => e.entityType === 'partner')).toBe(true);
  await expect(page.getByRole('status').filter({ hasText: 'Exported' })).toHaveText(
    `Exported ${shown} ${shown === 1 ? 'event' : 'events'}`,
  );

  const csvDownload = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Export CSV' }).click();
  const csv = await readFile((await (await csvDownload).path()) as string, 'utf8');
  expect(csv.trim().split('\r\n')).toHaveLength(shown + 1);

  await rows
    .first()
    .getByRole('button', { name: /Show changes/ })
    .click();
  await expect(page.getByRole('region', { name: /^Before and after for / })).toBeVisible();

  await filters.getByLabel('Action').fill(`no-such-action-${RUN}`);
  await filters.getByRole('button', { name: 'Apply filters' }).click();
  await expect(page).toHaveURL(new RegExp(`action=no-such-action-${RUN}`));
  await expect(page.getByText('No events match the filters')).toBeVisible();
});

test('REQ-WEB-004 AC6 a viewer sees no admin navigation and admin URLs show not authorized', async ({
  page,
}) => {
  await signIn(page, '/t/globex/');
  const nav = page.getByRole('navigation', { name: 'Main' });
  await expect(nav.getByRole('link', { name: 'Dashboard' })).toBeVisible();
  await expect(nav.getByRole('heading', { name: 'Admin' })).toHaveCount(0);
  for (const name of ['Users', 'API keys', 'Config bundles', 'Audit log']) {
    await expect(nav.getByRole('link', { name })).toHaveCount(0);
  }
  for (const path of ADMIN_PATHS) {
    await page.goto(`/t/globex/${path}`);
    await expect(page.getByRole('heading', { name: 'Not authorized' })).toBeVisible();
    await expect(page.getByRole('table')).toHaveCount(0);
  }
});

test('REQ-WEB-004 AC6 an admin sees the admin navigation group', async ({ page }) => {
  await signIn(page, '/t/acme/');
  const nav = page.getByRole('navigation', { name: 'Main' });
  await expect(nav.getByRole('heading', { name: 'Admin' })).toBeVisible();
  await nav.getByRole('link', { name: 'Audit log' }).click();
  await expect(page).toHaveURL(/\/t\/acme\/admin\/audit$/);
  await expect(page.getByRole('heading', { level: 1, name: 'Audit log' })).toBeVisible();
});

test('REQ-WEB-007 AC9 api keys, dialogs, the bundle diff and audit rows work by keyboard alone', async ({
  page,
}) => {
  await signIn(page, '/t/acme/admin/api-keys');
  const name = `Keyboard key ${RUN}`;
  await page.getByRole('button', { name: 'Create API key' }).focus();
  await page.keyboard.press('Enter');
  const form = page.getByRole('form', { name: 'Create API key' });
  await expect(form.getByLabel('Name')).toBeFocused();
  await page.keyboard.type(name);
  await page.keyboard.press('Tab'); // Admin
  await page.keyboard.press('Tab'); // Developer
  await page.keyboard.press('Tab'); // Operator
  await page.keyboard.press('Space');
  await expect(form.getByLabel('Operator')).toBeChecked();
  await page.keyboard.press('Tab');
  await page.keyboard.press('Tab');
  await expect(form.getByRole('button', { name: 'Create key' })).toBeFocused();
  await page.keyboard.press('Enter');
  const dialog = page.getByRole('dialog', { name: `API key ${name} created` });
  await expect(dialog).toBeVisible();
  // Focus stays inside the dialog while it is open.
  for (let i = 0; i < 6; i += 1) {
    await page.keyboard.press('Tab');
    expect(await dialog.evaluate((d) => d.contains(document.activeElement))).toBe(true);
  }
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  const row = page.getByRole('row').filter({ hasText: name });
  await row.getByRole('button', { name: `Revoke ${name}` }).focus();
  await page.keyboard.press('Enter');
  const revoke = page.getByRole('dialog', { name: `Revoke API key ${name}` });
  await expect(revoke).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(revoke).toBeHidden();
  await expect(row).toContainText('Active');

  await interceptUploads(page);
  await page.goto('/t/acme/admin/bundles');
  await page.getByLabel('Bundle file').setInputFiles({
    name: 'keys.zip',
    mimeType: 'application/zip',
    buffer: Buffer.from('PK'),
  });
  await page.getByRole('button', { name: 'Upload and preview' }).focus();
  await page.keyboard.press('Enter');
  const summary = page.getByText('Create IMPORTED');
  await summary.focus();
  await page.keyboard.press('Enter');
  const diff = page.getByRole('region', { name: 'IMPORTED before and after' });
  await expect(diff).toBeVisible();
  await page.keyboard.press('Tab');
  await expect(diff).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(page.getByRole('button', { name: 'Apply this diff' })).toBeFocused();

  await page.goto('/t/acme/admin/audit');
  const toggle = page.getByRole('button', { name: /Show changes/ }).first();
  await toggle.focus();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('button', { name: /Hide changes/ }).first()).toHaveAttribute(
    'aria-expanded',
    'true',
  );
  await page.keyboard.press('Tab');
  await expect(page.getByRole('region', { name: /^Before and after for / }).first()).toBeFocused();
});

for (const scheme of ['light', 'dark'] as const) {
  test(`REQ-WEB-007 AC8 admin screens pass axe in the ${scheme} theme`, async ({ page }) => {
    await page.emulateMedia({ colorScheme: scheme });
    await interceptUploads(page);
    await signIn(page, '/t/acme/admin/users');
    await expect(page.getByRole('table', { name: 'Members' })).toBeVisible();
    await axeBlocking(page, `users (${scheme})`);
    await page.goto('/t/acme/admin/api-keys');
    await expect(page.getByRole('table', { name: 'API keys' })).toBeVisible();
    await axeBlocking(page, `api keys (${scheme})`);
    await page.getByRole('button', { name: 'Create API key' }).click();
    await axeBlocking(page, `create key dialog (${scheme})`);
    await page.keyboard.press('Escape');
    await page.goto('/t/acme/admin/bundles');
    await page.getByLabel('Chosen entities').check();
    await expect(page.getByRole('group', { name: 'Partners' })).toBeVisible();
    await page.getByLabel('Bundle file').setInputFiles({
      name: 'axe.zip',
      mimeType: 'application/zip',
      buffer: Buffer.from('PK'),
    });
    await page.getByRole('button', { name: 'Upload and preview' }).click();
    await page.getByText('Create IMPORTED').click();
    await expect(page.getByRole('region', { name: 'IMPORTED before and after' })).toBeVisible();
    await axeBlocking(page, `bundles with diff (${scheme})`);
    await page.goto('/t/acme/admin/audit');
    await page
      .getByRole('button', { name: /Show changes/ })
      .first()
      .click();
    await axeBlocking(page, `audit with a row open (${scheme})`);
  });
}
