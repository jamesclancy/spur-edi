import { expect, test } from '@playwright/test';
import { axeBlocking, signIn } from './helpers.ts';

// WP-509 against the WP-008 mock API, whose in-memory world lasts for the run: names carry a
// per-run suffix so a rerun on the same server does not collide.
const RUN = Date.now().toString(36).slice(-5).toUpperCase();

test('REQ-WEB-004 partners are created and edited end to end and the list shows the result', async ({
  page,
}) => {
  await signIn(page, '/t/acme/config/partners');
  const code = `E2E-${RUN}`;
  await page.getByRole('button', { name: 'New partner' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel(/^Code/).fill(code);
  await dialog.getByLabel(/^Name/).fill('E2E partner');
  await dialog.getByLabel(/^Ack sla minutes/).fill('90');
  await dialog.getByRole('button', { name: 'Add identifiers' }).click();
  await dialog.getByLabel(/^Standard/).fill('X12');
  await dialog.getByLabel(/^Qualifier/).fill('ZZ');
  await dialog.getByLabel(/^Value/).fill(code);
  await dialog.getByRole('button', { name: 'Save' }).click();
  await expect(dialog).toBeHidden();
  const row = page.getByRole('row').filter({ hasText: code });
  await expect(row).toContainText(`X12 ZZ:${code}`);
  await expect(row).toContainText('90 min');

  await row.getByRole('button', { name: `Edit ${code}` }).click();
  await page.getByRole('dialog').getByLabel(/^Name/).fill('E2E partner renamed');
  await page.getByRole('dialog').getByRole('button', { name: 'Save' }).click();
  await expect(page.getByRole('row').filter({ hasText: code })).toContainText(
    'E2E partner renamed',
  );

  await page.getByLabel('Search').fill(code);
  await page.getByRole('button', { name: 'Apply filters' }).click();
  await expect(page).toHaveURL(new RegExp(`search=${code}`));
  await expect(page.getByRole('row')).toHaveCount(2);
});

test('WP-530 AC4 AC5 a group with no members is saved, listed and opened again', async ({
  page,
}) => {
  await signIn(page, '/t/acme/config/partners');
  const groups = page.getByRole('region', { name: 'Partner groups' });
  await expect(groups).toContainText('Prospects (PROSPECTS): 0 members');
  const code = `EMPTY-${RUN}`;
  await page.getByRole('button', { name: 'New group' }).click();
  let dialog = page.getByRole('dialog', { name: 'New group' });
  // Exact names: the member picker in the dialog lists partners whose names may contain them.
  await dialog.getByLabel('Code', { exact: true }).fill(code);
  await dialog.getByLabel('Name', { exact: true }).fill('E2E empty');
  await dialog.getByRole('button', { name: 'Save group', exact: true }).click();
  await expect(dialog).toBeHidden();
  await expect(groups).toContainText(`E2E empty (${code}): 0 members`);

  await page.getByRole('button', { name: `Edit group ${code}` }).click();
  dialog = page.getByRole('dialog', { name: `Edit group ${code}` });
  await dialog.getByLabel('Find partners', { exact: true }).fill('GLOBEX');
  await dialog.getByRole('button', { name: 'Add Globex Buyer (GLOBEX)', exact: true }).click();
  await dialog.getByRole('button', { name: 'Save group', exact: true }).click();
  await expect(dialog).toBeHidden();
  await expect(groups).toContainText(`E2E empty (${code}): 1 members`);

  await page.getByRole('button', { name: `Edit group ${code}` }).click();
  await dialog.getByRole('checkbox', { name: 'Globex Buyer (GLOBEX)', exact: true }).uncheck();
  await dialog.getByRole('button', { name: 'Save group', exact: true }).click();
  await expect(dialog).toBeHidden();
  await expect(groups).toContainText(`E2E empty (${code}): 0 members`);
});

test('REQ-WEB-009 channels are created from the generated form and edited end to end', async ({
  page,
}) => {
  await signIn(page, '/t/acme/config/channels');
  const code = `DIR-${RUN}`;
  await page.getByRole('button', { name: 'New channel' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel('Type').selectOption('localdir');
  await dialog.getByLabel(/^Code/).fill(code);
  await dialog.getByLabel(/^Name/).fill('E2E folder');
  await dialog.getByLabel(/^Folder/).fill('/tmp/in');
  await dialog.getByRole('button', { name: 'Save' }).click();
  await expect(dialog).toBeHidden();
  const row = page.getByRole('row').filter({ hasText: code });
  await expect(row).toContainText('localdir');

  await row.getByRole('button', { name: `Edit ${code}` }).click();
  await expect(page.getByRole('dialog').getByLabel(/^Folder/)).toHaveValue('/tmp/in');
  await page.getByRole('dialog').getByLabel('Active').uncheck();
  await page.getByRole('dialog').getByRole('button', { name: 'Save' }).click();
  await expect(page.getByRole('row').filter({ hasText: code })).toContainText('Inactive');
});

test('WP-827 REQ-WEB-012 AC1 AC5 a channel is cloned from its item page without host or secret', async ({
  page,
}) => {
  await signIn(page, '/t/acme/config/channels');
  await page.getByRole('link', { name: 'SFTP-IN', exact: true }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Channel SFTP-IN' })).toBeVisible();
  await page.getByRole('button', { name: 'Clone SFTP-IN' }).click();
  const dialog = page.getByRole('dialog', { name: 'Clone channel SFTP-IN' });
  await expect(dialog).toContainText('No secret is copied');
  for (const label of [/^Code/, /^Name/, /^Host(?! keys)/, /^Username/, /^Inbound path/]) {
    await expect(dialog.getByLabel(label)).toHaveValue('');
  }
  await expect(dialog.getByLabel(/^Schedule/)).toHaveValue('*/5 * * * *');
  await expect(dialog.getByLabel(/Password|Private key|Passphrase/)).toHaveCount(0);
  const code = `CLONE-${RUN}`;
  await dialog.getByLabel(/^Code/).fill(code);
  await dialog.getByLabel(/^Name/).fill('E2E clone');
  await dialog.getByLabel(/^Host(?! keys)/).fill('sftp.clone.test');
  await dialog.getByLabel(/^Username/).fill('clone');
  await dialog.getByLabel(/^Inbound path/).fill('/in');
  await dialog.getByRole('button', { name: 'Add host keys' }).click();
  await dialog.getByLabel(/^Host keys 1/).fill(`SHA256:${'c'.repeat(43)}`);
  await axeBlocking(page, 'filled channel clone form');
  await dialog.getByRole('button', { name: 'Save' }).click();
  await expect(page.getByRole('heading', { level: 1, name: `Channel ${code}` })).toBeVisible();
  await expect(page.getByLabel(/^Host(?! keys)/)).toHaveValue('sftp.clone.test');

  await page.goto('/t/acme/config/channels');
  await expect(page.getByRole('row').filter({ hasText: code })).toContainText('Not set');
  await expect(page.getByRole('row').filter({ hasText: 'SFTP-IN' })).toContainText('Set');
});

test('REQ-CH-005 test connection shows the typed error, then latency once a secret is set', async ({
  page,
}) => {
  await signIn(page, '/t/acme/config/channels');
  const row = page.getByRole('row').filter({ hasText: 'HTTP-IN' });
  await row.getByRole('button', { name: 'Test connection for HTTP-IN' }).click();
  await expect(row.getByRole('status')).toHaveText('CHANNEL_AUTH: No secret is set');

  const sftp = page.getByRole('row').filter({ hasText: 'SFTP-IN' });
  await sftp.getByRole('button', { name: 'Set secret for SFTP-IN' }).click();
  const password = page.getByRole('dialog').getByLabel(/^Password/);
  await expect(password).toHaveValue('');
  await password.fill('e2e-secret');
  await page.getByRole('dialog').getByRole('button', { name: 'Set secret' }).click();
  await expect(page.getByRole('dialog')).toBeHidden();
  // Wait for the refresh after the save, so the test hits the channel with its secret stored.
  await expect(sftp.getByRole('cell', { name: 'Set', exact: true })).toBeVisible();
  await sftp.getByRole('button', { name: 'Test connection for SFTP-IN' }).click();
  await expect(sftp.getByRole('status')).toHaveText('Connected in 42 ms');
  await expect(page.getByRole('region', { name: 'Egress IP addresses' })).toContainText(
    '203.0.113.10',
  );
});

test('REQ-WEB-004 a viewer sees the config screens read-only', async ({ page }) => {
  await signIn(page, '/t/globex/config/channels'); // Globex membership is Viewer
  await expect(page.getByRole('table', { name: 'Channels' })).toBeVisible();
  await expect(
    page.getByRole('button', { name: /New channel|Set secret|Test connection/ }),
  ).toHaveCount(0);
  await page.goto('/t/globex/config/partners');
  await expect(page.getByRole('table', { name: 'Partners' })).toBeVisible();
  await expect(page.getByRole('button', { name: /New partner|New group|^Delete/ })).toHaveCount(0);
});

for (const scheme of ['light', 'dark'] as const) {
  test(`REQ-WEB-007 partners and channels screens and forms pass axe in the ${scheme} theme`, async ({
    page,
  }) => {
    await page.emulateMedia({ colorScheme: scheme });
    await signIn(page, '/t/acme/config/partners');
    await axeBlocking(page, 'partners');
    await page.getByRole('button', { name: 'New partner' }).click();
    await page.getByRole('dialog').getByRole('button', { name: 'Add identifiers' }).click();
    await page.getByRole('dialog').getByRole('button', { name: 'Save' }).click();
    await expect(page.getByRole('dialog').getByRole('alert').first()).toBeVisible();
    await axeBlocking(page, 'partner form with errors');
    await page.keyboard.press('Escape');
    await page.getByRole('button', { name: 'New group' }).click();
    await expect(
      page.getByRole('dialog').getByRole('button', { name: /^Add / }).first(),
    ).toBeVisible();
    await axeBlocking(page, 'group form');
    await page.keyboard.press('Escape');

    await page.goto('/t/acme/config/channels');
    await axeBlocking(page, 'channels');
    await page.getByRole('button', { name: 'Edit SFTP-IN' }).click();
    await axeBlocking(page, 'channel form');
    await page.keyboard.press('Escape');
    await page.getByRole('button', { name: 'Set secret for SFTP-IN' }).click();
    await axeBlocking(page, 'secret form');
  });
}

test('REQ-WEB-007 the channel form is usable by keyboard with labelled fields and announced errors', async ({
  page,
}) => {
  await signIn(page, '/t/acme/config/channels');
  await page.getByRole('button', { name: 'New channel' }).focus();
  await page.keyboard.press('Enter');
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByLabel('Direction')).toBeFocused();
  // Submit the empty form by keyboard: errors are announced and focus moves to the first one.
  await dialog.getByRole('button', { name: 'Save' }).focus();
  await page.keyboard.press('Enter');
  await expect(dialog.getByRole('alert').first()).toHaveText('Code is required');
  await expect(dialog.getByLabel(/^Code/)).toBeFocused();
  await expect(dialog.getByLabel(/^Code/)).toHaveAttribute('aria-invalid', 'true');
  await page.keyboard.type(`KEY-${RUN}`);
  await page.keyboard.press('Tab');
  await expect(dialog.getByLabel(/^Name/)).toBeFocused();
});

for (const scheme of ['light', 'dark'] as const) {
  test(`REQ-WEB-007 the partner Groups and Envelope profiles tabs and the delete dialog pass axe in the ${scheme} theme`, async ({
    page,
  }) => {
    await page.emulateMedia({ colorScheme: scheme });
    await signIn(page, '/t/acme/config/partners');
    await page.getByRole('button', { name: 'Edit GLOBEX' }).click();
    const dialog = page.getByRole('dialog');
    await dialog.getByRole('tab', { name: 'Groups' }).click();
    await expect(dialog.getByRole('form', { name: 'Groups of GLOBEX' })).toBeVisible();
    await axeBlocking(page, 'partner groups tab');

    await dialog.getByRole('tab', { name: 'Envelope profiles' }).click();
    await expect(dialog.getByRole('form', { name: 'EDIFACT envelope profile' })).toBeVisible();
    await dialog.getByRole('button', { name: 'Add envelope profile' }).click();
    await expect(dialog.getByRole('form', { name: 'New X12 envelope profile' })).toBeVisible();
    await axeBlocking(page, 'partner envelope profiles tab');
    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();

    await page.getByRole('button', { name: 'Delete GLOBEX' }).click();
    await expect(page.getByRole('dialog', { name: 'Delete partner GLOBEX' })).toBeVisible();
    await axeBlocking(page, 'delete partner dialog');
    await page.getByRole('dialog').getByRole('button', { name: 'Cancel' }).click();
    await expect(page.getByRole('dialog')).toBeHidden();
  });
}

test('REQ-WEB-007 an envelope profile is added by keyboard with labelled fields and announced errors', async ({
  page,
}) => {
  await signIn(page, '/t/acme/config/partners');
  const code = `KBD-${RUN}`;
  await page.getByRole('button', { name: 'New partner' }).click();
  await page.getByRole('dialog').getByLabel(/^Code/).fill(code);
  await page.getByRole('dialog').getByLabel(/^Name/).fill('Keyboard partner');
  await page.getByRole('dialog').getByRole('button', { name: 'Save' }).click();
  await expect(page.getByRole('dialog')).toBeHidden();

  await page.getByRole('button', { name: `Edit ${code}` }).focus();
  await page.keyboard.press('Enter');
  const dialog = page.getByRole('dialog');
  // Tabs follow the WAI-ARIA pattern: arrow keys move between them and select.
  await dialog.getByRole('tab', { name: 'Partner' }).focus();
  await page.keyboard.press('ArrowRight');
  await expect(dialog.getByRole('tab', { name: 'Groups' })).toHaveAttribute(
    'aria-selected',
    'true',
  );
  await page.keyboard.press('ArrowRight');
  await expect(dialog.getByRole('tab', { name: 'Envelope profiles' })).toHaveAttribute(
    'aria-selected',
    'true',
  );
  await page.keyboard.press('Tab');
  await page.keyboard.press('Tab');
  await expect(dialog.getByLabel('Editype')).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(dialog.getByRole('button', { name: 'Add envelope profile' })).toBeFocused();
  await page.keyboard.press('Enter');
  const form = dialog.getByRole('form', { name: /^New \w+ envelope profile$/ });
  await expect(form).toBeVisible();
  const editype = (await form.getAttribute('aria-label'))?.split(' ')[1];
  const field = editype === 'X12' ? /^Sender qualifier/ : /^Syntax identifier/;
  await form.getByLabel(field).focus();
  await page.keyboard.type('x');
  await form.getByRole('button', { name: 'Save' }).focus();
  await page.keyboard.press('Enter');
  await expect(form.getByRole('alert').first()).toHaveText('Does not match the expected format');
  await expect(form.getByLabel(field)).toBeFocused();
  await expect(form.getByLabel(field)).toHaveAttribute('aria-invalid', 'true');
  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.type(editype === 'X12' ? 'ZZ' : 'UNOC');
  await form.getByRole('button', { name: 'Save' }).focus();
  await page.keyboard.press('Enter');
  // The saved profile shows in the open dialog after the refresh.
  await expect(dialog.getByRole('form', { name: `${editype} envelope profile` })).toBeVisible();
});
