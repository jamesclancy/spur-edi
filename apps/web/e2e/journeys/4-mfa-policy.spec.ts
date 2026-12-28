import { type Browser, expect, test } from '@playwright/test';
import { signIn } from './stack-helpers.ts';

// WP-711 AC7 (CR-041) on the local stack: the admin, signed in with MFA (`amr`), requires MFA for
// acme on the users screen; signed in without it, the console shows the MFA-required page and no
// tenant data. The seeded admin belongs to acme only, so even the unscoped `me` is refused. Each
// sign-in has its own browser context, so the clean-up, which turns the setting off again in a
// fresh context, never depends on the state of the page under test. Tagged e2e-stack.

const MFA = { amr: ['pwd', 'otp'] };
const BOX = /Require multi-factor sign-in/;

/** Signs in with MFA in a new context and sets acme's requirement through the users screen. */
async function setMfa(browser: Browser, on: boolean) {
  const context = await browser.newContext();
  try {
    const page = await context.newPage();
    await signIn(page, '/t/acme/admin/users', 'admin@spur.local', MFA);
    const box = page.getByRole('checkbox', { name: BOX });
    if ((await box.isChecked()) !== on) {
      await box.setChecked(on);
      await page.getByRole('button', { name: 'Save' }).click();
      // Scoped to the section: `next dev` adds a status indicator of its own.
      const section = page.getByRole('region', { name: 'Sign-in security' });
      await expect(section.getByRole('status')).toContainText(
        on ? 'now requires multi-factor sign-in' : 'no longer requires multi-factor sign-in',
      );
    }
  } finally {
    await context.close();
  }
}

test('WP-711 AC7 @e2e-stack a user without MFA in a tenant that requires it sees the MFA-required page and no tenant data', async ({
  browser,
}) => {
  try {
    // Inside the try: a failure after Save has still turned the setting on.
    await setMfa(browser, true);
    const context = await browser.newContext();
    try {
      const page = await context.newPage();
      await signIn(page, '/t/acme/');
      await expect(
        page.getByRole('heading', { name: 'Multi-factor sign-in required' }),
      ).toBeVisible();
      await expect(page.getByRole('navigation', { name: 'Main' })).toHaveCount(0);
      await expect(page.getByRole('heading', { name: 'Dashboard' })).toHaveCount(0);
      // The root page shows it too, rather than an error.
      await page.goto('/');
      await expect(
        page.getByRole('heading', { name: 'Multi-factor sign-in required' }),
      ).toBeVisible();
    } finally {
      await context.close();
    }
  } finally {
    await setMfa(browser, false);
  }
});
