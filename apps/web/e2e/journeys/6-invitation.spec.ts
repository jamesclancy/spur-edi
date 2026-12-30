import { randomUUID } from 'node:crypto';
import { expect, type Page, test } from '@playwright/test';
import { axeBlocking } from '../helpers.ts';
import { signIn, signInAs } from './stack-helpers.ts';

// WP-805 AC6 on the local stack: an admin invites a new email from the users screen, the email
// arrives in the stack's Mailpit, the invited person (who has never signed in) opens the link,
// signs in, accepts and lands in the tenant; axe finds no serious issue on the users screen or the
// invitation page (REQ-WEB-007). Each person has their own browser context. Tagged e2e-stack.

const MAILPIT = process.env.E2E_MAILPIT_URL ?? 'http://127.0.0.1:8025';
const LINK = /\/invite\/[A-Za-z0-9_-]{43}/;

/** The invitation path from the newest email to `to`, polling Mailpit's API until it arrives. */
async function invitationPath(page: Page, to: string): Promise<string> {
  let path: string | undefined;
  await expect
    .poll(
      async () => {
        const found = await page.request.get(`${MAILPIT}/api/v1/search`, {
          params: { query: `to:"${to}"` },
        });
        const { messages } = (await found.json()) as { messages: { ID: string }[] };
        const [newest] = messages;
        if (newest === undefined) return false;
        const message = await page.request.get(`${MAILPIT}/api/v1/message/${newest.ID}`);
        const { Text } = (await message.json()) as { Text: string };
        path = LINK.exec(Text)?.[0];
        return path !== undefined;
      },
      { timeout: 60_000 },
    )
    .toBe(true);
  return path as string;
}

test('WP-805 AC6 @e2e-stack an admin invites by email and the invitee accepts from the emailed link', async ({
  browser,
}) => {
  const id = randomUUID();
  const email = `invitee-${id.slice(0, 8)}@spur.local`;
  const admin = await browser.newContext();
  const invitee = await browser.newContext();
  try {
    const adminPage = await admin.newPage();
    await signIn(adminPage, '/t/acme/admin/users');
    const form = adminPage.getByRole('form', { name: 'Invite a user' });
    await form.getByLabel('Email').fill(email);
    await form.getByLabel('Role').selectOption('OPERATOR');
    await form.getByRole('button', { name: 'Invite' }).click();
    await expect(form.getByRole('status')).toContainText(`Invitation sent to ${email}`);
    const pending = adminPage.getByRole('table', { name: 'Pending invitations' });
    await expect(pending.getByRole('row', { name: new RegExp(email) })).toBeVisible();
    await axeBlocking(adminPage, 'users screen with a pending invitation');

    const path = await invitationPath(adminPage, email);
    const page = await invitee.newPage();
    // Signed out: the link goes to sign-in and comes back to the same page (AC3).
    await signInAs(page, path, { sub: id, email, name: 'Invited Person' });
    await expect(page).toHaveURL(new RegExp(`${path}$`));
    await expect(page).toHaveTitle(/^Invitation/);
    await expect(page.getByRole('main')).toContainText('as Operator');
    await axeBlocking(page, 'invitation page');
    await page.getByRole('button', { name: 'Accept invitation' }).click();
    await page.waitForURL((url) => url.pathname.replace(/\/$/, '') === '/t/acme');
    await expect(page.getByRole('navigation', { name: 'Main' })).toBeVisible();

    // A used link gets the one generic message (AC4).
    await page.goto(path);
    await expect(page.getByRole('main')).toContainText('This invitation cannot be used');

    // The admin's list no longer shows it, and the person is a member.
    await adminPage.reload();
    await expect(adminPage.getByRole('table', { name: 'Members' })).toContainText(email);
    await expect(pending.getByText(email)).toHaveCount(0);
  } finally {
    await admin.close();
    await invitee.close();
  }
});
