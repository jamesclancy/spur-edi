import type { Page } from '@playwright/test';
import { continueWithEmail } from '../helpers.ts';

// Helpers shared by the section 17 journeys on the local stack (playwright.stack.config.ts).

/** The seeded users' subjects (docker/mock-oauth2-server/config.json, packages/db seed). */
const USERS = {
  'admin@spur.local': { sub: '00000000-0000-4000-8000-00000000a001', name: 'Local Admin' },
  'operator@spur.local': { sub: '00000000-0000-4000-8000-00000000a003', name: 'Local Operator' },
  'viewer@spur.local': { sub: '00000000-0000-4000-8000-00000000a004', name: 'Local Viewer' },
} as const;

/**
 * Signs in through mock-oauth2-server's login form as a seeded user. The form's claims field
 * carries the seeded subject: in the authorization code flow the server's request mappings do not
 * apply, so the subject would otherwise be the typed user name, which has no membership
 * (follow-up recorded in WP-512's PR).
 */
export async function signIn(
  page: Page,
  path = '/t/acme/',
  user: keyof typeof USERS = 'admin@spur.local',
  /** Claims added to the token, such as `amr` for a sign-in with MFA (CR-041). */
  extraClaims: Record<string, unknown> = {},
) {
  await signInAs(page, path, { email: user, ...USERS[user] }, extraClaims);
}

/** Signs in as any person, such as one who has never signed in before (WP-805). */
export async function signInAs(
  page: Page,
  path: string,
  { sub, email, name }: { sub: string; email: string; name: string },
  extraClaims: Record<string, unknown> = {},
) {
  await page.goto(path);
  await continueWithEmail(page, email);
  await page.locator('input[name="username"]').fill(email);
  await page.locator('textarea[name="claims"]').fill(
    JSON.stringify({
      sub,
      email,
      email_verified: true,
      name,
      aud: ['spur-web', 'spur-api'],
      ...extraClaims,
    }),
  );
  await page.locator('input[type="submit"], button[type="submit"]').first().click();
  const want = new URL(path, 'http://x').pathname.replace(/\/$/, '');
  await page.waitForURL((url) => url.pathname.replace(/\/$/, '') === want);
}

/**
 * Presigned S3 requests from the browser. The local stack's bucket has no CORS rules, so the
 * browser cannot PUT to it from the console's origin (follow-up recorded in WP-512's PR). The
 * request still goes to the local S3 server, sent by Playwright instead of the page, and the
 * answer gets the CORS headers the bucket should send.
 */
export async function passPresignedRequests(page: Page) {
  const cors = {
    'access-control-allow-origin': '*',
    'access-control-allow-methods': 'GET, PUT',
    'access-control-allow-headers': '*',
  };
  await page.route(/X-Amz-Signature=/, async (route) => {
    if (route.request().method() === 'OPTIONS') {
      await route.fulfill({ status: 204, headers: cors });
      return;
    }
    const response = await route.fetch();
    await route.fulfill({ response, headers: { ...response.headers(), ...cors } });
  });
}

/** Reloads `path` until `check` passes: the worker polls and processes in the background. */
export async function eventually(
  page: Page,
  path: string,
  check: () => Promise<void>,
  timeoutMs = 120_000,
) {
  const deadline = performance.now() + timeoutMs;
  for (;;) {
    await page.goto(path);
    try {
      await check();
      return;
    } catch (error) {
      if (performance.now() > deadline) throw error;
      await page.waitForTimeout(3_000);
    }
  }
}
