import { createHmac, randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { HttpTwin } from '../../../../packages/channels/test/http-twin.ts';
import { axeBlocking } from '../helpers.ts';
import { signIn } from './stack-helpers.ts';

// WP-814 on the local stack (AC1 to AC4): an admin creates a subscription, sets its URL to the
// HTTP twin (never shown again), rotates the secret and sees it once, sends a test event and sees
// its delivery in the log after the next poll; the twin's request verifies with that secret
// (Q-962). Non-admins get no Webhooks entry and the not-authorized page. axe finds no serious
// issue (REQ-WEB-007). Tagged e2e-stack.

test('WP-814 AC1 AC3 AC4 @e2e-stack an admin sets up a webhook and a test event reaches the twin', async ({
  page,
}) => {
  const twin = await new HttpTwin().start();
  const name = `ERP ${randomUUID().slice(0, 8)}`;
  try {
    await signIn(page, '/t/acme/admin/webhooks');
    await expect(page.getByRole('heading', { level: 1, name: 'Webhooks' })).toBeVisible();
    await axeBlocking(page, 'webhooks screen');

    await page.getByRole('button', { name: 'Add subscription' }).click();
    const form = page.getByRole('form', { name: 'Webhook subscription' });
    await form.getByLabel('Name').fill(name);
    await form.getByRole('checkbox', { name: 'Sent' }).check();
    await form.getByRole('checkbox', { name: 'Failed' }).check();
    await axeBlocking(page, 'webhook subscription form');
    await form.getByRole('button', { name: 'Save' }).click();
    const row = page
      .getByRole('table', { name: 'Webhook subscriptions' })
      .getByRole('row', { name: new RegExp(name) });
    await expect(row).toContainText('No URL set');

    // AC1: the URL is write-only.
    const url = `${twin.url}/partner`;
    await page.getByRole('button', { name: `Set URL of ${name}` }).click();
    await page.getByLabel('New webhook URL').fill(url);
    await page.getByRole('button', { name: 'Set URL', exact: true }).click();
    await expect(row).toContainText('URL set');
    expect(await page.content()).not.toContain(twin.url);

    // AC1: the secret shows once; reopening the screen does not show it.
    await page.getByRole('button', { name: `Rotate secret of ${name}` }).click();
    const dialog = page.getByRole('dialog', { name: `Signing secret of ${name}` });
    const secret = await dialog.getByLabel('Secret').inputValue();
    expect(secret.length).toBeGreaterThanOrEqual(32);
    await axeBlocking(page, 'webhook secret dialog');
    await dialog.getByRole('button', { name: 'Done' }).click();
    await expect(dialog).toHaveCount(0);
    expect(await page.content()).not.toContain(secret);
    await page.reload();
    await expect(row).toBeVisible();
    expect(await page.content()).not.toContain(secret);

    // AC3: a test event adds a delivery log row after the next poll, without a reload.
    await page.getByLabel('Subscription', { exact: true }).selectOption({ label: name });
    await page.getByRole('button', { name: `Send test event to ${name}` }).click();
    await expect(page.getByRole('status').filter({ hasText: 'Test event queued' })).toBeVisible();
    const log = page.getByRole('table', { name: `Deliveries of ${name}` });
    await expect(log.getByRole('cell', { name: 'delivered' })).toBeVisible({ timeout: 90_000 });
    await axeBlocking(page, 'webhooks screen with a delivery');

    // The twin's request carries the Q-962 signature for the secret shown once.
    const [request] = twin.partnerRequests();
    expect(request).toBeDefined();
    const id = String(request?.headers['spur-webhook-id']);
    const timestamp = String(request?.headers['spur-webhook-timestamp']);
    const mac = createHmac('sha256', secret)
      .update(`${id}.${timestamp}.${request?.body.toString('utf8')}`)
      .digest('hex');
    expect(String(request?.headers['spur-webhook-signature'])).toContain(`v1=${mac}`);

    await page.getByRole('button', { name: `Delete ${name}` }).click();
    await page.getByRole('button', { name: 'Delete subscription' }).click();
    await expect(row).toHaveCount(0);
  } finally {
    await twin.close();
  }
});

test('WP-814 AC2 @e2e-stack an operator has no Webhooks entry and the route is not allowed', async ({
  page,
}) => {
  await signIn(page, '/t/acme/', 'operator@spur.local');
  const nav = page.getByRole('navigation', { name: 'Main' });
  await expect(nav).toBeVisible();
  await expect(nav.getByRole('link', { name: 'Webhooks' })).toHaveCount(0);
  await page.goto('/t/acme/admin/webhooks');
  await expect(page.getByRole('heading', { name: 'Not authorized' })).toBeVisible();
  await expect(page.getByRole('table')).toHaveCount(0);
  await axeBlocking(page, 'webhooks not authorized');
});
