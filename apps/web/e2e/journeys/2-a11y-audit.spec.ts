import { writeFile } from 'node:fs/promises';
import { expect, type Page, test } from '@playwright/test';
import { AXE_TAGS, axeAnalyze, continueWithEmail, isBlocking } from '../helpers.ts';

// Gate G5 accessibility audit (WP-512 AC8, REQ-WEB-007): an axe pass over every section 14 screen
// in the light and dark themes on the local stack, written to one report,
// apps/web/e2e/a11y-report.json, for the gate review. Tagged e2e-stack.
// Item pages (`/config/<screen>/[id]`, `/trace/[artifactId]`, the mapping studio) open the first
// item their list links to, so the audit needs no fixed ids. Run after the journeys, which leave a
// sent file and its trace behind.

const REPORT = new URL('../a11y-report.json', import.meta.url);
const ADMIN_SUB = '00000000-0000-4000-8000-00000000a001';

interface Screen {
  /** Section 14 screen name. */
  screen: string;
  /** Path under /t/acme, or the list path whose first item link to follow. */
  path: string;
  /** For an item page: the href prefix of the item links on `path`. */
  itemLink?: string;
}

const SCREENS: Screen[] = [
  { screen: 'Dashboard', path: '' },
  { screen: 'Errors', path: 'errors' },
  { screen: 'Inbound', path: 'inbound' },
  { screen: 'Documents', path: 'documents' },
  { screen: 'Outbound', path: 'outbound' },
  // WP-843: the Trace landing page, then a trace opened from its recent inbound files.
  { screen: 'Trace', path: 'trace' },
  { screen: 'Trace item', path: 'trace', itemLink: '/t/acme/trace/' },
  { screen: 'Runs', path: 'runs' },
  { screen: 'Partners', path: 'config/partners' },
  { screen: 'Partners item', path: 'config/partners', itemLink: '/t/acme/config/partners/' },
  { screen: 'Channels', path: 'config/channels' },
  { screen: 'Channels item', path: 'config/channels', itemLink: '/t/acme/config/channels/' },
  { screen: 'Routes', path: 'config/routes' },
  { screen: 'Routes item', path: 'config/routes', itemLink: '/t/acme/config/routes/' },
  { screen: 'Translations', path: 'config/translations' },
  {
    screen: 'Translations item',
    path: 'config/translations',
    itemLink: '/t/acme/config/translations/',
  },
  { screen: 'Grammars', path: 'config/grammars' },
  { screen: 'Grammars item', path: 'config/grammars', itemLink: '/t/acme/config/grammars/' },
  { screen: 'Mapping studio list', path: 'config/mappings' },
  { screen: 'Mapping studio', path: 'config/mappings', itemLink: '/t/acme/config/mappings/' },
  { screen: 'Code lists', path: 'config/code-lists' },
  { screen: 'Code lists item', path: 'config/code-lists', itemLink: '/t/acme/config/code-lists/' },
  { screen: 'Counters and state', path: 'config/counters' },
  { screen: 'Users', path: 'admin/users' },
  { screen: 'API keys', path: 'admin/api-keys' },
  { screen: 'Config bundles', path: 'admin/bundles' },
  { screen: 'Audit log', path: 'admin/audit' },
  { screen: 'Alert rules', path: 'admin/alert-rules' },
  { screen: 'Webhooks', path: 'admin/webhooks' },
  { screen: 'Sign-in', path: 'admin/sign-in' },
];

interface Finding {
  id: string;
  impact: string | null;
  help: string;
  helpUrl: string;
  nodes: number;
  targets: string[];
}

interface Entry {
  screen: string;
  path: string;
  theme: 'light' | 'dark';
  violations: Finding[];
}

async function signIn(page: Page) {
  await page.goto('/t/acme/');
  await continueWithEmail(page, 'admin@spur.local');
  await page.locator('input[name="username"]').fill('admin@spur.local');
  // See 1-journeys.spec.ts: the seeded subject goes in the claims field.
  await page.locator('textarea[name="claims"]').fill(
    JSON.stringify({
      sub: ADMIN_SUB,
      email: 'admin@spur.local',
      email_verified: true,
      name: 'Local Admin',
      aud: ['spur-web', 'spur-api'],
    }),
  );
  await page.locator('input[type="submit"], button[type="submit"]').first().click();
  await page.waitForURL((url) => url.pathname.replace(/\/$/, '') === '/t/acme');
}

/** Opens a screen; for an item page, follows the first item link on its list. */
async function open(page: Page, s: Screen): Promise<string> {
  // `next dev` keeps a connection open, so the load event can lag; the heading says it rendered.
  await page.goto(`/t/acme/${s.path}`, { waitUntil: 'domcontentloaded' });
  await expect(page.getByRole('heading', { level: 1 }).first()).toBeVisible();
  if (s.itemLink) {
    const link = page.locator(`main a[href^="${s.itemLink}"]`).first();
    await expect(link, `${s.screen}: an item to open on /t/acme/${s.path}`).toBeVisible();
    await link.click();
    await page.waitForURL((url) => url.pathname.startsWith(s.itemLink as string));
    await expect(page.getByRole('heading', { level: 1 }).first()).toBeVisible();
  }
  // Let client queries settle; monitoring lists poll every 5 s, so idle may never last long.
  await page.waitForLoadState('networkidle', { timeout: 15_000 }).catch(() => undefined);
  return new URL(page.url()).pathname + new URL(page.url()).search;
}

test('REQ-WEB-007 AC8 @e2e-stack every section 14 screen passes axe in both themes, in one report', async ({
  page,
}) => {
  test.setTimeout(15 * 60_000);
  const entries: Entry[] = [];
  await signIn(page);
  for (const theme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme: theme });
    for (const s of SCREENS) {
      const path = await open(page, s);
      expect(await page.evaluate(() => document.documentElement.classList.contains('dark'))).toBe(
        theme === 'dark',
      );
      const result = await axeAnalyze(page);
      entries.push({
        screen: s.screen,
        path,
        theme,
        violations: result.violations.map((v) => ({
          id: v.id,
          impact: v.impact ?? null,
          help: v.help,
          helpUrl: v.helpUrl,
          nodes: v.nodes.length,
          targets: v.nodes.slice(0, 5).map((n) => n.target.join(' ')),
        })),
      });
    }
  }
  const count = (impact: string) =>
    entries.reduce((n, e) => n + e.violations.filter((v) => v.impact === impact).length, 0);
  const report = {
    gate: 'G5',
    workPackage: 'WP-512',
    generatedAt: new Date().toISOString(),
    target: 'pnpm dev (local stack, real API)',
    axeTags: AXE_TAGS,
    themes: ['light', 'dark'],
    screens: SCREENS.map((s) => s.screen),
    summary: {
      pages: entries.length,
      critical: count('critical'),
      serious: count('serious'),
      moderate: count('moderate'),
      minor: count('minor'),
    },
    results: entries,
  };
  await writeFile(REPORT, `${JSON.stringify(report, null, 2)}\n`);
  const blocking = entries.flatMap((e) =>
    e.violations.filter(isBlocking).map((v) => `${e.screen} (${e.theme}): ${v.id} ${v.help}`),
  );
  expect(blocking).toEqual([]);
});
