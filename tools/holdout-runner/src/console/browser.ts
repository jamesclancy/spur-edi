// The browser side of console journeys (WP-314m): one headless Chromium per run, a fresh context
// per journey in the step's theme, sign-in as a seeded user through the local stack's OIDC flow,
// and the ConsolePage of journey.ts on Playwright. Elements are found with getByRole and
// getByLabel only; the one CSS lookup is the identity provider's own login form, which is not
// the console.
import AxeBuilder from '@axe-core/playwright';
import {
  type Browser,
  type BrowserContext,
  chromium,
  type Locator,
  type Page,
} from '@playwright/test';
import { SEED_USERS } from '@spur/db';
import type { Role } from '../target.ts';
import { type AuditViolation, type ConsolePage, ITEM_WAIT_MS, type Query } from './journey.ts';

/** The axe tags of WCAG 2.2 level A and AA, as apps/web/e2e/journeys/2-a11y-audit.spec.ts uses. */
export const AUDIT_TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'];

/** A Playwright role name; the manifest's role is passed as given and Playwright checks it. */
type AriaRole = Parameters<Page['getByRole']>[0];

function locate(page: Page, query: Query): Locator {
  if ('label' in query) return page.getByLabel(query.label, { exact: true });
  // The manifest names the role; Playwright refuses a role it does not know.
  return page.getByRole(query.role as AriaRole, {
    name: query.name,
    ...(typeof query.name === 'string' ? { exact: true } : {}),
  });
}

/** True when one of the elements is visible and has text. */
async function hasText(found: Locator): Promise<boolean> {
  for (const element of await found.all()) {
    if (!(await element.isVisible())) continue;
    if ((await element.innerText()).trim() !== '') return true;
  }
  return false;
}

/** The ConsolePage of journey.ts on a Playwright page. */
export function playwrightPage(page: Page, waitMs: number = ITEM_WAIT_MS): ConsolePage {
  return {
    async goto(path) {
      const response = await page.goto(path, { waitUntil: 'domcontentloaded' });
      return response?.status();
    },
    // getByRole leaves out what the accessibility tree hides: the rest of the page while a modal
    // dialog is open (WP-541), and a closed dialog.
    content: async () => ({
      main: await hasText(page.getByRole('main')),
      dialog:
        (await hasText(page.getByRole('dialog'))) || (await hasText(page.getByRole('alertdialog'))),
    }),
    count: (query) => locate(page, query).count(),
    async click(query) {
      await locate(page, query).click({ timeout: waitMs });
    },
    async fill(query, text) {
      await locate(page, query).fill(text, { timeout: waitMs });
    },
    async select(query, option) {
      const field = locate(page, query);
      const native = await field.evaluate((el) => el.tagName === 'SELECT');
      if (native) {
        await field.selectOption({ label: option }, { timeout: waitMs });
        return;
      }
      // A combobox that is not a <select>: open it, then pick the option by its accessible name.
      await field.click({ timeout: waitMs });
      await page.getByRole('option', { name: option, exact: true }).click({ timeout: waitMs });
    },
    async setChecked(query, checked) {
      await locate(page, query).setChecked(checked, { timeout: waitMs });
    },
    async press(key) {
      await page.keyboard.press(key);
    },
    async focused(query) {
      const found = locate(page, query);
      if ((await found.count()) !== 1) return false;
      return found.evaluate((el) => el === document.activeElement);
    },
    focusKey: () =>
      page.evaluate(() => {
        // A number per element, kept on the window; the element itself never leaves the page.
        const w = window as unknown as {
          __spurFocusIds?: WeakMap<Element, number>;
          __spurFocusNext?: number;
        };
        w.__spurFocusIds ??= new WeakMap();
        const at = document.activeElement ?? document.body;
        let id = w.__spurFocusIds.get(at);
        if (id === undefined) {
          id = w.__spurFocusNext ?? 1;
          w.__spurFocusNext = id + 1;
          w.__spurFocusIds.set(at, id);
        }
        return String(id);
      }),
    async settle(ms) {
      await page.waitForLoadState('load', { timeout: ms }).catch(() => {});
      // Monitoring lists poll every 5 s (REQ-WEB-006), so the network may never stay idle long.
      await page.waitForLoadState('networkidle', { timeout: ms }).catch(() => {});
    },
    async audit(): Promise<AuditViolation[]> {
      const result = await new AxeBuilder({ page }).withTags(AUDIT_TAGS).analyze();
      // Rule ids, impacts and node counts only: node details never leave this function.
      return result.violations.map((v) => ({ id: v.id, impact: v.impact, nodes: v.nodes.length }));
    },
  };
}

/** The OIDC subject and email of each section 15 role's seeded user (packages/db seed). */
export function seededUser(role: Role): { sub: string; email: string; name: string } {
  const user = SEED_USERS.find((u) => u.email === `${role}@spur.local`);
  if (user === undefined || user.oidcSubject === undefined || user.oidcSubject === null) {
    throw new Error(`no seeded user for ${role}`);
  }
  return { sub: user.oidcSubject, email: user.email, name: user.name ?? role };
}

/**
 * Signs in to the console at `path` as the seeded user of `role`: the console's sign-in page takes
 * the email, then redirects to the local stack's mock-oauth2-server, whose login form takes the user and the claims (the seeded
 * subject, as apps/web/e2e/journeys does), and back. Resolves once the console shows `path`.
 */
export async function signIn(page: Page, path: string, role: Role, waitMs: number): Promise<void> {
  const user = seededUser(role);
  await page.goto(path, { waitUntil: 'domcontentloaded' });
  // WP-810: the console asks for the email first, then redirects to the identity provider.
  await page.waitForURL((url) => url.pathname === '/sign-in', { timeout: waitMs });
  await page.getByLabel('Work email').fill(user.email, { timeout: waitMs });
  await page.getByRole('button', { name: 'Continue' }).click({ timeout: waitMs });
  await page.waitForURL((url) => url.pathname.endsWith('/authorize'), { timeout: waitMs });
  // The identity provider's form, not the console: CSS is fine here.
  await page.locator('input[name="username"]').fill(user.email, { timeout: waitMs });
  await page.locator('textarea[name="claims"]').fill(
    JSON.stringify({
      sub: user.sub,
      email: user.email,
      email_verified: true,
      name: user.name,
      aud: ['spur-web', 'spur-api'],
    }),
    { timeout: waitMs },
  );
  await page.locator('input[type="submit"], button[type="submit"]').first().click();
  const want = new URL(path, 'http://x').pathname.replace(/\/$/, '');
  await page.waitForURL((url) => url.pathname.replace(/\/$/, '') === want, { timeout: waitMs * 3 });
}

export interface JourneyContext {
  /** The console's origin, for example http://127.0.0.1:41234. */
  baseUrl: string;
  theme: 'light' | 'dark';
}

/** Launches Chromium once, on first use, and opens a fresh context per journey. */
export interface Browsers {
  /** Runs `use` on a page of a new context, closed afterwards whatever happens. */
  withPage<T>(context: JourneyContext, use: (page: Page) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

export function browsers(
  env: Record<string, string | undefined> = {},
  launch: () => Promise<Browser> = () =>
    chromium.launch({
      headless: true,
      ...(env.PLAYWRIGHT_CHROMIUM_EXECUTABLE
        ? { executablePath: env.PLAYWRIGHT_CHROMIUM_EXECUTABLE }
        : {}),
    }),
): Browsers {
  let started: Promise<Browser> | undefined;
  return {
    async withPage(context, use) {
      started ??= launch();
      const browser = await started;
      // The theme is the user preference the console honours: prefers-color-scheme, with an
      // empty localStorage in a fresh context (packages/ui themeScript).
      const ctx: BrowserContext = await browser.newContext({
        baseURL: context.baseUrl,
        colorScheme: context.theme,
      });
      try {
        ctx.setDefaultTimeout(ITEM_WAIT_MS);
        ctx.setDefaultNavigationTimeout(60_000);
        return await use(await ctx.newPage());
      } finally {
        await ctx.close().catch(() => {});
      }
    },
    async close() {
      const browser = await started?.catch(() => undefined);
      started = undefined;
      await browser?.close().catch(() => {});
    },
  };
}
