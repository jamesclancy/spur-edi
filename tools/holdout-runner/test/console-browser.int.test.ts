import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { browsers, playwrightPage } from '../src/console/browser.ts';
import { type JourneyItem, runJourney } from '../src/console/journey.ts';

// WP-314m AC4 to AC7 in a real headless Chromium (Playwright, @axe-core/playwright) against
// synthetic pages on a random loopback port: keyboard reachability, WCAG 2.2 AA audits in the
// light and dark themes, and symptoms without page content. No stack is needed.

const PAGE_TEXT = 'SYNTHETIC-PAGE-TEXT-4711';
const FIELD_VALUE = 'SYNTHETIC-FIELD-VALUE';

const page = (title: string, body: string, style = '') => `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>${title}</title>
<style>body { background: #fff; color: #111; } ${style}</style></head>
<body><main><h1>${title}</h1>${body}</main></body></html>`;

const page404 = `<!doctype html><html lang="en"><head><title>404: This page could not be found.</title>
</head><body><div><h1>404</h1><div><h2>This page could not be found.</h2></div></div></body></html>`;

/**
 * A screen with a confirm dialog, built as the console's Radix dialog is (packages/ui
 * DialogContent): opening it puts the dialog in a portal at the end of the body and hides
 * everything else from the accessibility tree with aria-hidden, main landmark included (WP-541).
 * `inDialog` is extra markup inside the dialog, to inject a violation.
 */
const dialogPage = (inDialog = '') => `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Outbound</title>
<style>
  body { background: #fff; color: #111; }
  .overlay { position: fixed; inset: 0; background: rgba(0, 0, 0, 0.5); }
  [role=dialog] { position: fixed; top: 20%; left: 20%; background: #fff; color: #111;
    padding: 1rem; }
  button { background: #fff; color: #111; border: 1px solid #111; }
  @media (prefers-color-scheme: dark) {
    body, [role=dialog], button { background: #111; color: #eee; border-color: #eee; }
  }
</style></head>
<body><div id="app"><main><h1>Outbound</h1><p>${PAGE_TEXT}</p>
<button id="discard">Discard</button></main></div>
<script>
  document.getElementById('discard').addEventListener('click', () => {
    document.getElementById('app').setAttribute('aria-hidden', 'true');
    const overlay = document.createElement('div');
    overlay.className = 'overlay';
    const dialog = document.createElement('div');
    dialog.setAttribute('role', 'dialog');
    dialog.setAttribute('aria-labelledby', 'confirm-title');
    dialog.setAttribute('aria-describedby', 'confirm-text');
    dialog.tabIndex = -1;
    dialog.innerHTML = '<h2 id="confirm-title">Discard this file?</h2>' +
      '<p id="confirm-text">The file is not sent again.</p>' +
      '<button>Cancel</button> <button>Discard file</button>' + ${JSON.stringify(inDialog)};
    document.body.append(overlay, dialog);
    dialog.querySelector('button').focus();
  });
</script></body></html>`;

const PAGES: Record<string, string> = {
  '/t/demo/outbound': dialogPage(),
  // The same dialog with a button that has no accessible name inside it.
  '/t/demo/outbound-broken': dialogPage('<button style="width:32px;height:32px"></button>'),
  // 200, but nothing to audit: no main landmark, and an empty body.
  '/t/demo/blank':
    '<!doctype html><html lang="en"><head><title>Blank</title></head><body></body></html>',
  '/t/demo/no-main': page404,
  // A clean page: a list with one row, a labelled field and a button reachable by Tab.
  '/t/demo/errors': page(
    'Errors',
    `<p>${PAGE_TEXT}</p>
     <table><caption>Errors</caption><thead><tr><th>File</th></tr></thead>
       <tbody><tr><td>broken.edi</td></tr></tbody></table>
     <label for="reason">Reason</label> <input id="reason">
     <label><input type="checkbox" id="pick"> Select broken.edi</label>
     <button id="retry" onclick="document.getElementById('done').textContent='Retried'">Retry</button>
     <p role="status" id="done"></p>`,
  ),
  // The Retry button is out of the Tab order: a pointer reaches it, a keyboard cannot.
  '/t/demo/no-keyboard': page(
    'No keyboard',
    `<a href="#top">Top</a>
     <div role="button" aria-label="Retry" onclick="this.textContent='x'">Retry</div>`,
  ),
  // A known serious violation: text far below the contrast minimum, and a button without a name.
  '/t/demo/violations': page(
    'Violations',
    `<p style="color:#eee">${PAGE_TEXT}</p><p style="color:#eee">more</p><button></button>`,
  ),
  // Fine in the light theme; in the dark theme, dark grey text on black.
  '/t/demo/dark': page(
    'Theme',
    `<p class="text">${PAGE_TEXT}</p>`,
    '@media (prefers-color-scheme: dark) { body { background: #000; } .text { color: #222; } }',
  ),
};

let server: Server;
let base: string;
const chrome = browsers(process.env);

beforeAll(async () => {
  server = createServer((req, res) => {
    const html = PAGES[new URL(req.url ?? '/', 'http://x').pathname];
    const path = new URL(req.url ?? '/', 'http://x').pathname;
    if (path === '/t/demo/missing') {
      // As Next answers an unknown path: a 404 with a page that has no main landmark.
      res.writeHead(404, { 'content-type': 'text/html; charset=utf-8' });
      res.end(page404);
    } else if (path === '/t/demo/broken') res.writeHead(500).end();
    else if (html === undefined) res.writeHead(404).end();
    else res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(html);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await chrome.close();
  server?.close();
});

/** Runs a journey in a fresh context, as the console runner does after signing in. */
function journey(
  items: JourneyItem[],
  options: { keyboard?: boolean; theme?: 'light' | 'dark' } = {},
): Promise<string | undefined> {
  return chrome.withPage({ baseUrl: base, theme: options.theme ?? 'light' }, (p) =>
    runJourney(
      {
        page: playwrightPage(p, 3_000),
        tenantSlug: 'demo',
        keyboard: options.keyboard ?? false,
        itemId: async () => 'unused',
        artifactId: async () => 'unused',
        now: () => performance.now(),
        sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
        waitMs: 3_000,
      },
      items,
    ),
  );
}

// The pages are served under /t/demo, as section 14 screens are: `goto screen errors` opens one.
const errors: JourneyItem = { goto: { screen: 'errors' } };
const gotoPath = (path: string): JourneyItem =>
  ({ goto: { screen: path } }) as unknown as JourneyItem;

describe('WP-314m journeys in Chromium', () => {
  it('WP-314m AC5 goto fails on a 404 or 500 page; audit refuses a page with nothing to audit', async () => {
    expect(await journey([gotoPath('missing'), { audit: {} }])).toBe(
      'item 1 (goto): the page answered HTTP 404',
    );
    expect(await journey([gotoPath('broken'), { audit: {} }])).toBe(
      'item 1 (goto): the page answered HTTP 500',
    );
    for (const path of ['blank', 'no-main']) {
      expect(await journey([gotoPath(path), { audit: {} }])).toBe(
        'item 2 (audit): the page has no main landmark or open dialog with text to audit',
      );
    }
  });

  it('WP-314m AC1 AC4 a journey fills, checks and retries by role and label, with the pointer and with the keyboard', async () => {
    const items: JourneyItem[] = [
      errors,
      { see: { role: 'row', name: '*broken.edi*', count: 1 } },
      { fill: { label: 'Reason', text: FIELD_VALUE } },
      { check: { label: 'Select broken.edi' } },
      { click: { role: 'button', name: 'Retry' } },
      { see: { role: 'status', name: '*' } },
      { audit: {} },
    ];
    expect(await journey(items)).toBeUndefined();
    expect(await journey(items, { keyboard: true })).toBeUndefined();
  });

  it('WP-314m AC4 a control Tab cannot reach fails with the item number, role and name', async () => {
    const items: JourneyItem[] = [
      gotoPath('no-keyboard'),
      { click: { role: 'button', name: 'Retry' } },
    ];
    expect(await journey(items)).toBeUndefined();
    expect(await journey(items, { keyboard: true })).toBe(
      'item 2 (click): button "Retry" cannot be reached with Tab or Shift+Tab',
    );
  });

  it('WP-314m AC5 AC7 audit passes on a clean page and fails on a known serious violation with rule ids and counts only', async () => {
    expect(await journey([errors, { audit: {} }])).toBeUndefined();
    const symptom = await journey([gotoPath('violations'), { audit: {} }]);
    expect(symptom).toBe(
      'item 2 (audit): audit found serious or critical violations: ' +
        'button-name (1 node), color-contrast (2 nodes)',
    );
    expect(symptom).not.toContain(PAGE_TEXT);
    expect(symptom).not.toMatch(/<|#|http|\bp\b|selector/);
  });

  it('WP-314m AC6 theme dark audits the page in the dark theme', async () => {
    const items = [gotoPath('dark'), { audit: {} }];
    expect(await journey(items, { theme: 'light' })).toBeUndefined();
    expect(await journey(items, { theme: 'dark' })).toBe(
      // The heading keeps the light theme's dark text too: two nodes on black.
      'item 2 (audit): audit found serious or critical violations: color-contrast (2 nodes)',
    );
  });

  it('REQ-WEB-007 CR-037 section 10 AC4 audit runs while a console modal dialog is open, in the light and the dark theme', async () => {
    const open: JourneyItem[] = [
      gotoPath('outbound'),
      { click: { role: 'button', name: 'Discard' } },
      { see: { role: 'dialog', name: 'Discard this file?', count: 1 } },
      // The dialog hides the main landmark: the page is still audited, never taken for empty.
      { notSee: { role: 'main', name: '*' } },
      { audit: {} },
    ];
    expect(await journey(open, { theme: 'light' })).toBeUndefined();
    expect(await journey(open, { theme: 'dark' })).toBeUndefined();
  });

  it('REQ-WEB-007 CR-037 sections 10 and 15 AC4 a serious violation inside the open dialog fails the audit with its rule id only', async () => {
    for (const theme of ['light', 'dark'] as const) {
      const symptom = await journey(
        [
          gotoPath('outbound-broken'),
          { click: { role: 'button', name: 'Discard' } },
          { see: { role: 'dialog', name: 'Discard this file?', count: 1 } },
          { audit: {} },
        ],
        { theme },
      );
      expect(symptom).toBe(
        'item 4 (audit): audit found serious or critical violations: button-name (1 node)',
      );
      expect(symptom).not.toContain(PAGE_TEXT);
      expect(symptom).not.toContain('Discard');
    }
  });

  it('WP-314m AC7 failures name the item and what it looked for, never page text or field values', async () => {
    const symptoms = [
      await journey([errors, { see: { role: 'row', name: 'nothing' } }]),
      await journey([errors, { notSee: { role: 'button', name: 'Retry' } }]),
      await journey([errors, { fill: { label: 'Missing', text: FIELD_VALUE } }]),
    ];
    expect(symptoms).toEqual([
      'item 2 (see): row "nothing" not seen within 3 s (found 0, expected at least 1)',
      'item 2 (notSee): button "Retry" still seen after 3 s (found 1)',
      'item 2 (fill): found 0 of field labelled "Missing" within 3 s, expected 1',
    ]);
    const all = symptoms.join('\n');
    expect(all).not.toContain(PAGE_TEXT);
    expect(all).not.toContain(FIELD_VALUE);
    expect(all).not.toContain(base);
  });
});
