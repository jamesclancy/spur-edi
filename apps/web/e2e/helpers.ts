import { readFileSync } from 'node:fs';
import AxeBuilder from '@axe-core/playwright';
import { expect, type Locator, type Page, request } from '@playwright/test';
import type { RecordedRequest } from './recorder.ts';

export const JWT = /eyJ[\w-]+\.eyJ[\w-]+\.[\w-]+/;

/** Follows the redirect to mock-oauth2-server's login form and signs in as the given user. */
export async function signIn(
  page: Page,
  path = '/t/acme/',
  user = 'admin@spur.local',
): Promise<URL> {
  await page.goto(path);
  await continueWithEmail(page, user);
  const authorize = new URL(page.url());
  await page.locator('input[name="username"]').fill(user);
  await page.locator('input[type="submit"], button[type="submit"]').first().click();
  const want = new URL(path, 'http://x').pathname.replace(/\/$/, '');
  await page.waitForURL((url) => url.pathname.replace(/\/$/, '') === want);
  return authorize;
}

/**
 * WP-810: the email step of the console's sign-in page, then the identity provider's page.
 * Shared by the mock and stack journeys.
 */
export async function continueWithEmail(page: Page, email: string) {
  await page.waitForURL(/\/sign-in\?/);
  await page.getByLabel('Work email').fill(email);
  await page.getByRole('button', { name: 'Continue' }).click();
  await page.waitForURL(/\/spur-local\/authorize/);
}

/** What the API has received so far (see recorder.ts). */
export async function apiRequests(): Promise<RecordedRequest[]> {
  const ctx = await request.newContext();
  const res = await ctx.get(`${process.env.E2E_API_URL}/__requests`);
  expect(res.ok()).toBe(true);
  const seen = (await res.json()) as RecordedRequest[];
  await ctx.dispose();
  return seen;
}

export function manifest(): Record<string, string> {
  return JSON.parse(
    readFileSync(new URL('../src/gql/persisted-documents.json', import.meta.url), 'utf8'),
  );
}

/**
 * Collects the CSP violations the page reports (R-06, Q-481): the browser's own console messages
 * and every `securitypolicyviolation` event, including one for a caught `new Function` probe.
 * Call it before the first navigation.
 */
export async function watchCspViolations(page: Page): Promise<string[]> {
  const violations: string[] = [];
  page.on('console', (msg) => {
    if (/Content[- ]Security[- ]Policy|unsafe-eval/i.test(msg.text())) violations.push(msg.text());
  });
  await page.addInitScript(() => {
    document.addEventListener('securitypolicyviolation', (e) => {
      console.error(
        `Content Security Policy violation: ${e.violatedDirective} ${e.blockedURI} ${e.sourceFile}:${e.lineNumber}:${e.columnNumber}`,
      );
    });
  });
  return violations;
}

/** axe-core is not a direct dependency, so its types come through @axe-core/playwright. */
export type AxeResults = Awaited<ReturnType<AxeBuilder['analyze']>>;

/**
 * The axe tags every console audit runs (REQ-WEB-007, WP-540): WCAG 2.0, 2.1 and 2.2 at levels A
 * and AA, the holdout runner's set. `wcag21a` carries SC 2.5.3 Label in Name
 * (`label-content-name-mismatch`).
 */
export const AXE_TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'];

/** Runs axe with {@link AXE_TAGS} over the page, or only over `include` when given. */
export async function axeAnalyze(page: Page, include?: string): Promise<AxeResults> {
  const builder = new AxeBuilder({ page }).withTags(AXE_TAGS);
  return (include ? builder.include(include) : builder).analyze();
}

/** Serious and critical violations block a page. */
export const isBlocking = (v: { impact?: string | null }) =>
  v.impact === 'serious' || v.impact === 'critical';

/** The blocking violations on the page (or in `include`), one line each, prefixed by `where`. */
export async function axeViolations(
  page: Page,
  where: string,
  include?: string,
): Promise<string[]> {
  const result = await axeAnalyze(page, include);
  return result.violations
    .filter(isBlocking)
    .map((v) => `${where}: ${v.id} ${v.help} ${v.nodes.map((n) => n.target.join(' ')).join(', ')}`);
}

/** Fails the test when the page (or `include`) has a serious or critical axe violation. */
export async function axeBlocking(page: Page, where: string, include?: string): Promise<void> {
  expect(await axeViolations(page, where, include)).toEqual([]);
}

/** The `label-content-name-mismatch` violations only, for the SC 2.5.3 tests (WP-540). */
export async function labelInNameViolations(page: Page, where: string): Promise<string[]> {
  return (await axeViolations(page, where)).filter((line) =>
    line.startsWith(`${where}: label-content-name-mismatch `),
  );
}

/**
 * Asserts that a control's accessible name, as the browser's accessibility tree computes it,
 * contains its visible text (SC 2.5.3 Label in Name), ignoring case and punctuation as axe does.
 */
export async function expectNameContainsText(control: Locator): Promise<void> {
  // Words hold only letters and digits, so they need no escaping in the pattern.
  const words = (await control.innerText()).split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  expect(words.length).toBeGreaterThan(0);
  await expect(control).toHaveAccessibleName(
    new RegExp(`(^|[^\\p{L}\\p{N}])${words.join('[^\\p{L}\\p{N}]+')}($|[^\\p{L}\\p{N}])`, 'iu'),
  );
}
