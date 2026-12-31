import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { axeBlocking } from '../helpers.ts';
import { signIn } from './stack-helpers.ts';

// WP-810 AC6 on the local stack: an admin adds the tenant's provider and a domain (the local API
// verifies `.test` domains without DNS), turns it on and invites a user of that domain. The user
// enters the email on the sign-in page, is sent to the provider (mock-oauth2-server stands in for
// it, with the provider claim the Cognito trigger would add), accepts and lands in the tenant. axe
// finds no serious issue on the Sign-in screen or the sign-in page (REQ-WEB-007). Tagged e2e-stack.

const MAILPIT = process.env.E2E_MAILPIT_URL ?? 'http://127.0.0.1:8025';
const LINK = /\/invite\/[A-Za-z0-9_-]{43}/;

test('WP-810 AC6 @e2e-stack @tenant-sso an admin connects a provider and its user signs in through it', async ({
  browser,
}) => {
  const id = randomUUID().slice(0, 8);
  const domain = `sso-${id}.test`;
  const email = `user-${id}@${domain}`;
  const admin = await browser.newContext();
  const user = await browser.newContext();
  try {
    const page = await admin.newPage();
    await signIn(page, '/t/acme/admin/sign-in');
    const form = page.getByRole('form', { name: 'Identity provider' });
    await form.getByLabel('Type').selectOption('SAML');
    await form.getByLabel('Metadata URL').fill('https://idp.example.test/metadata');
    await form.getByRole('button', { name: 'Save provider' }).click();
    const claim = page.getByRole('form', { name: 'Add a domain' });
    await claim.getByLabel('Domain').fill(domain);
    await claim.getByRole('button', { name: 'Add domain' }).click();
    const row = page.getByRole('table', { name: 'Email domains' }).getByRole('row', {
      name: new RegExp(domain.replace('.', '\\.')),
    });
    await expect(row).toContainText(`_spur-verify.${domain}`);
    await row.getByRole('button', { name: `Verify ${domain}` }).click();
    await expect(row).toContainText('Verified');
    const toggle = page.getByRole('button', { name: /^Turn (on|off)$/ });
    if ((await toggle.textContent()) === 'Turn on') await toggle.click();
    await expect(page.getByRole('button', { name: 'Turn off' })).toBeVisible();
    await axeBlocking(page, 'sign-in screen');

    // An invitation, since nobody gets a membership just by signing in (Q-967).
    await page.goto('/t/acme/admin/users');
    const invite = page.getByRole('form', { name: 'Invite a user' });
    await invite.getByLabel('Email').fill(email);
    await invite.getByRole('button', { name: 'Invite' }).click();
    await expect(invite.getByRole('status')).toContainText(`Invitation sent to ${email}`);
    let path: string | undefined;
    await expect
      .poll(
        async () => {
          const found = await page.request.get(`${MAILPIT}/api/v1/search`, {
            params: { query: `to:"${email}"` },
          });
          const [newest] = ((await found.json()) as { messages: { ID: string }[] }).messages;
          if (newest === undefined) return false;
          const message = await page.request.get(`${MAILPIT}/api/v1/message/${newest.ID}`);
          path = LINK.exec(((await message.json()) as { Text: string }).Text)?.[0];
          return path !== undefined;
        },
        { timeout: 60_000 },
      )
      .toBe(true);

    const visitor = await user.newPage();
    await visitor.goto(path as string);
    await visitor.waitForURL(/\/sign-in\?/);
    await axeBlocking(visitor, 'sign-in page');
    await visitor.getByLabel('Work email').fill(email);
    await visitor.getByRole('button', { name: 'Continue' }).click();
    await visitor.waitForURL(/\/spur-local\/authorize/);
    // AC4: the authorization request names the tenant's provider.
    const provider = new URL(visitor.url()).searchParams.get('identity_provider');
    expect(provider).toMatch(/^spur-[a-z2-7]{26}$/);
    await visitor.locator('input[name="username"]').fill(email);
    await visitor.locator('textarea[name="claims"]').fill(
      JSON.stringify({
        sub: randomUUID(),
        email,
        email_verified: true,
        name: 'SSO User',
        aud: ['spur-web', 'spur-api'],
        spur_idp: provider,
      }),
    );
    await visitor.locator('input[type="submit"], button[type="submit"]').first().click();
    await visitor.waitForURL((url) => url.pathname === path);
    await visitor.getByRole('button', { name: 'Accept invitation' }).click();
    await visitor.waitForURL((url) => url.pathname.replace(/\/$/, '') === '/t/acme');
    await expect(visitor.getByRole('navigation', { name: 'Main' })).toBeVisible();

    // Leave the shared stack as it was for the other journeys.
    await page.goto('/t/acme/admin/sign-in');
    await page.getByRole('button', { name: 'Turn off' }).click();
    await expect(page.getByRole('button', { name: 'Turn on' })).toBeVisible();
  } finally {
    await admin.close();
    await user.close();
  }
});
