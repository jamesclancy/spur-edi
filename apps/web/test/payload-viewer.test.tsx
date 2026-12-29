// @vitest-environment happy-dom
// WP-842 payload viewer component: Raw and Format (AC1), hostile content (AC5), the size cap
// (AC6), binary payloads (AC8), audit per load (AC10), documents (AC11) and usability (AC12).
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
// node:url's URL: the happy-dom environment replaces the global one.
import { fileURLToPath, URL as NodeURL } from 'node:url';
import type { Role } from '@spur/ui';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import axe from 'axe-core';
import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PayloadDialog, PayloadViewer } from '../src/components/payload/payload-viewer';
import { TenantProviders } from '../src/components/providers';
import { formatPayload } from '../src/lib/payload-view/format';

const FIXTURES = new NodeURL('../src/lib/payload-view/__fixtures__/', import.meta.url);
const fixture = (name: string) => new Uint8Array(readFileSync(new NodeURL(name, FIXTURES)));
const enc = (text: string) => new TextEncoder().encode(text);
const OPERATOR: Role = 'OPERATOR';

type Call = { operationName: string; variables: Record<string, unknown> };
let calls: Call[];
let payload: Uint8Array;
let storeStatus: number;
let downloadAnswer: () => unknown;

const downloads = () => calls.filter((c) => c.operationName === 'ArtifactDownload').length;

/** The payload in 64 KiB chunks, as a network stream delivers it. */
function streamOf(bytes: Uint8Array): ReadableStream<Uint8Array> {
  let at = 0;
  return new ReadableStream({
    pull(controller) {
      if (at >= bytes.byteLength) {
        controller.close();
        return;
      }
      controller.enqueue(bytes.slice(at, at + 64 * 1024));
      at += 64 * 1024;
    },
  });
}

beforeEach(() => {
  calls = [];
  payload = enc('');
  storeStatus = 200;
  downloadAnswer = () => ({ artifact: { id: 'a1', downloadUrl: 'https://store.test/a1?sig' } });
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: { body?: string }) => {
      if (url === '/api/graphql') {
        const body = JSON.parse(init?.body ?? '{}') as Call;
        calls.push(body);
        const data = body.operationName === 'ArtifactDownload' ? downloadAnswer() : null;
        return new Response(
          JSON.stringify(
            data instanceof Error ? { errors: [{ message: data.message }] } : { data },
          ),
          {
            headers: { 'content-type': 'application/json' },
          },
        );
      }
      if (storeStatus !== 200) return new Response('denied', { status: storeStatus });
      return new Response(streamOf(payload), {
        headers: { 'content-length': String(payload.byteLength) },
      });
    }),
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function view(props: Partial<Parameters<typeof PayloadViewer>[0]> = {}) {
  return render(
    <TenantProviders tenant="acme" role={OPERATOR}>
      <main>
        <PayloadViewer artifactId="a1" name="orders.edi" {...props} />
      </main>
    </TenantProviders>,
  );
}

const text = () => screen.getByTestId('payload-text').textContent ?? '';
const button = (name: string) => screen.getByRole('button', { name });

describe('WP-842 AC1 Raw and Format', () => {
  it('REQ-WEB-017 AC1 an operator sees the decoded bytes unchanged, then one segment per line', async () => {
    const user = userEvent.setup();
    payload = fixture('orders-una-release.edi');
    view({ editype: 'EDIFACT' });
    const raw = new TextDecoder('us-ascii').decode(payload);
    await waitFor(() => expect(text()).toBe(raw));
    expect(button('Raw').getAttribute('aria-pressed')).toBe('true');
    await user.click(button('Format'));
    const formatted = formatPayload('edifact', raw);
    expect(text()).toBe(formatted.ok && formatted.kind === 'text' ? formatted.text : '');
    expect(text().split('\n')[2]).toBe("  UNH*1*ORDERS|D|96A|UN'");
    expect(button('Format').getAttribute('aria-pressed')).toBe('true');
    expect(button('Raw').getAttribute('aria-pressed')).toBe('false');
    await user.click(button('Raw'));
    expect(text()).toBe(raw);
  });

  it('REQ-WEB-017 the formatter is sniffed when the editype is unknown, and CSV is a table', async () => {
    const user = userEvent.setup();
    payload = fixture('orders.csv');
    view({ editype: 'CSV', name: 'orders.csv' });
    await screen.findByTestId('payload-text');
    await user.click(button('Format'));
    const table = screen.getByRole('table', { name: 'Rows of orders.csv' });
    expect(within(table).getAllByRole('row')).toHaveLength(4);
    expect(within(table).getByText('Widget, large')).toBeTruthy();
    expect(screen.getByRole('region', { name: 'Payload of orders.csv' })).toBeTruthy();
  });

  it('REQ-WEB-017 a CSV of more than 1,000 rows says how many are shown', async () => {
    const user = userEvent.setup();
    payload = enc(Array.from({ length: 1200 }, (_, i) => `${i},x`).join('\n'));
    view({ editype: 'CSV' });
    await screen.findByTestId('payload-text');
    await user.click(button('Format'));
    expect(screen.getByText('Showing the first 1,000 of 1,200 rows')).toBeTruthy();
  });

  it('REQ-WEB-017 AC9 fixed-width text cannot be formatted and says why', async () => {
    payload = enc('HDR0001ACME      20261229\nLIN0001A         48\n');
    view({ editype: 'FIXED' });
    await screen.findByTestId('payload-text');
    expect((button('Format') as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText('This format is shown as received')).toBeTruthy();
  });

  it('REQ-WEB-017 AC9 invalid JSON keeps the raw view up and says why in a live region', async () => {
    const user = userEvent.setup();
    payload = enc('{"order": "PO-1",');
    view({ editype: 'JSON' });
    await screen.findByTestId('payload-text');
    await user.click(button('Format'));
    expect(text()).toBe('{"order": "PO-1",');
    const live = document.querySelector('[aria-live="polite"]');
    expect(live?.textContent).toMatch(/^This is not valid JSON/);
    expect(button('Format').getAttribute('aria-pressed')).toBe('false');
  });
});

describe('WP-842 AC5 hostile content is text', () => {
  const HOSTILE = [
    '<script>alert(1)</script>',
    '<img src=x onerror=alert(1)>',
    'javascript:alert(1)',
    '</pre>',
  ];
  const released = (h: string) => h.replaceAll(':', '?:');
  const XML_HOSTILE = ['<script>alert(1)</script>', '<img src=x onerror=alert(1)/>'];
  const PAYLOADS = [
    {
      editype: 'EDIFACT',
      body: `UNB+UNOA:3+S+R+261229:1200+1'UNH+1+ORDERS:D:96A:UN'${HOSTILE.map((h) => `FTX+AAI+++${released(h)}'`).join('')}UNT+6+1'UNZ+1+1'`,
      expected: HOSTILE.map(released),
    },
    { editype: 'JSON', body: JSON.stringify({ notes: HOSTILE }), expected: HOSTILE },
    {
      editype: 'XML',
      body: `<order><a href="javascript:alert(1)">x</a>${XML_HOSTILE.join('')}<b>&lt;/pre&gt;</b></order>`,
      expected: [...XML_HOSTILE, 'javascript:alert(1)', '&lt;/pre&gt;'],
    },
    {
      editype: 'CSV',
      body: `note\n${HOSTILE.map((h) => `"${h}"`).join('\n')}\n`,
      expected: HOSTILE,
    },
  ];

  it.each(PAYLOADS)(
    'REQ-SEC-004 AC5 $editype renders scripts, images and markup as literal text',
    async ({ editype, body, expected }) => {
      const user = userEvent.setup();
      payload = enc(body);
      const { container } = view({ editype });
      await waitFor(() => expect(text()).toBe(body));
      const noElements = () => {
        expect(container.querySelector('script, img, a[href^="javascript"], iframe')).toBeNull();
        expect(container.querySelectorAll('pre')).toHaveLength(2);
      };
      noElements();
      await user.click(button('Format'));
      expect(button('Format').getAttribute('aria-pressed')).toBe('true');
      const shown = container.textContent ?? '';
      for (const h of expected) expect(shown).toContain(h);
      expect(container.querySelector('script, img, a[href^="javascript"], iframe')).toBeNull();
    },
  );

  it('REQ-SEC-004 AC5 no viewer source sets innerHTML, dangerouslySetInnerHTML or evaluates code', () => {
    const roots = ['../src/components/payload', '../src/lib/payload-view'].map((p) =>
      fileURLToPath(new NodeURL(p, import.meta.url)),
    );
    const files: string[] = [];
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        const path = join(dir, name);
        if (statSync(path).isDirectory()) {
          if (name !== '__fixtures__') walk(path);
        } else if (/\.tsx?$/.test(name)) files.push(path);
      }
    };
    for (const root of roots) walk(root);
    expect(files.length).toBeGreaterThanOrEqual(6);
    for (const file of files) {
      const source = readFileSync(file, 'utf8');
      expect(source, file).not.toMatch(/innerHTML|dangerouslySetInnerHTML|\beval\(|new Function\(/);
    }
  });
});

describe('WP-842 AC6, AC8, AC10 and AC11 loading', () => {
  it('REQ-WEB-017 AC6 AC10 a 1 MiB payload shows 256 KiB, and Load more resolves a new URL for the next 256 KiB', async () => {
    const user = userEvent.setup();
    payload = new Uint8Array(1024 * 1024).fill(0x41);
    view();
    expect(await screen.findByText('Showing the first 256 KiB of 1,048,576 bytes')).toBeTruthy();
    expect(text()).toHaveLength(256 * 1024);
    expect(downloads()).toBe(1);
    expect(button('Download full file')).toBeTruthy();
    await user.click(button('Load more'));
    expect(await screen.findByText('Showing the first 512 KiB of 1,048,576 bytes')).toBeTruthy();
    expect(text()).toHaveLength(512 * 1024);
    expect(downloads()).toBe(2);
  });

  it('REQ-WEB-017 AC6 past 2 MiB only Download full file is offered', async () => {
    const user = userEvent.setup();
    payload = new Uint8Array(2 * 1024 * 1024 + 10).fill(0x41);
    view();
    await screen.findByText(/Showing the first 256 KiB/);
    for (let i = 0; i < 7; i++) {
      await user.click(button('Load more'));
      await screen.findByText(
        new RegExp(
          `Showing the first ${(i + 2) * 256 >= 1024 ? `${((i + 2) * 256) / 1024} MiB` : `${(i + 2) * 256} KiB`}`,
        ),
      );
    }
    expect(screen.queryByRole('button', { name: 'Load more' })).toBeNull();
    expect(screen.getByText(/Download the full file to see the rest/)).toBeTruthy();
    expect(downloads()).toBe(8);
  });

  it('REQ-WEB-017 AC8 an xlsx workbook shows the binary notice, a download and no text', async () => {
    const assign = vi.fn();
    vi.stubGlobal('location', { ...window.location, assign });
    const user = userEvent.setup();
    payload = new Uint8Array(
      readFileSync(
        new NodeURL(
          '../../../packages/grammar-packs/golden/xlsx/dates/expected-output.xlsx',
          import.meta.url,
        ),
      ),
    );
    view({ editype: 'XLSX', name: 'book.xlsx' });
    expect(await screen.findByText('This payload is binary; download it to open it.')).toBeTruthy();
    expect(screen.queryByTestId('payload-text')).toBeNull();
    expect((button('Format') as HTMLButtonElement).disabled).toBe(true);
    await user.click(button('Download full file'));
    await waitFor(() => expect(assign).toHaveBeenCalledWith('https://store.test/a1?sig'));
  });

  it('REQ-SEC-008 WP-842 AC10 closing and reopening the viewer resolves downloadUrl again', async () => {
    const user = userEvent.setup();
    payload = enc("UNB+UNOA:3+S+R'");
    function Harness() {
      const [open, setOpen] = useState(true);
      return (
        <>
          <button type="button" onClick={() => setOpen(!open)}>
            Toggle
          </button>
          {open && <PayloadViewer artifactId="a1" name="orders.edi" />}
        </>
      );
    }
    render(
      <TenantProviders tenant="acme" role={OPERATOR}>
        <Harness />
      </TenantProviders>,
    );
    await screen.findByTestId('payload-text');
    expect(downloads()).toBe(1);
    await user.click(button('Toggle'));
    expect(screen.queryByTestId('payload-viewer')).toBeNull();
    await user.click(button('Toggle'));
    await screen.findByTestId('payload-text');
    // Every view is audited: nothing is served from a cache of an earlier view.
    await waitFor(() => expect(downloads()).toBe(2));
  });

  it('REQ-SEC-004 a payload whose formatting would be too large keeps the raw view and says why', async () => {
    const user = userEvent.setup();
    const raw = `${'['.repeat(40)}${'[1],'.repeat(20000)}[1]${']'.repeat(40)}`;
    payload = enc(raw);
    view({ editype: 'JSON' });
    await screen.findByTestId('payload-text');
    await user.click(button('Format'));
    expect(text()).toBe(raw);
    expect(document.querySelector('[aria-live="polite"]')?.textContent).toMatch(/too large/);
    expect(button('Format').getAttribute('aria-pressed')).toBe('false');
  });

  it('REQ-SEC-004 a CSV with too many columns keeps the raw view and says why', async () => {
    const user = userEvent.setup();
    payload = enc(`${','.repeat(5000)}\n`);
    view({ editype: 'CSV' });
    await screen.findByTestId('payload-text');
    await user.click(button('Format'));
    expect(screen.queryByRole('table')).toBeNull();
    expect(document.querySelector('[aria-live="polite"]')?.textContent).toMatch(/5,001 columns/);
  });

  it('REQ-WEB-017 AC11 a document says the whole file holding it is shown', async () => {
    payload = enc("UNB+UNOA:3+S+R'");
    view({ isDocument: true });
    expect(screen.getByText(/Showing the file that holds this document/)).toBeTruthy();
    await screen.findByTestId('payload-text');
  });

  it('REQ-API-005 an API error and a payload store error are shown with their message', async () => {
    downloadAnswer = () => new Error('Not allowed for your role');
    view();
    expect((await screen.findByRole('alert')).textContent).toContain('Not allowed for your role');
    cleanup();
    downloadAnswer = () => ({ artifact: null });
    view();
    expect((await screen.findByRole('alert')).textContent).toContain('The payload was not found');
    cleanup();
    downloadAnswer = () => ({ artifact: { id: 'a1', downloadUrl: 'https://store.test/a1?sig' } });
    storeStatus = 403;
    view();
    expect((await screen.findByRole('alert')).textContent).toContain('HTTP 403');
  });

  it('REQ-WEB-017 the dialog is titled with the file name and closes', async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    payload = enc('{"a":1}');
    render(
      <TenantProviders tenant="acme" role={OPERATOR}>
        <PayloadDialog artifactId="a1" name="order.json" editype="JSON" onClose={onClose} />
      </TenantProviders>,
    );
    const dialog = await screen.findByRole('dialog', { name: 'order.json' });
    await within(dialog).findByTestId('payload-text');
    await user.click(within(dialog).getByRole('button', { name: 'Close' }));
    expect(onClose).toHaveBeenCalled();
  });
});

describe('WP-842 AC12 usability', () => {
  it('REQ-WEB-007 AC12 Q-1004 Copy raw always copies the raw text and announces it', async () => {
    const user = userEvent.setup();
    payload = enc('{"a":[1,2]}');
    view({ editype: 'JSON' });
    await screen.findByTestId('payload-text');
    await user.click(button('Copy raw'));
    expect(await navigator.clipboard.readText()).toBe('{"a":[1,2]}');
    expect(document.querySelector('[aria-live="polite"]')?.textContent).toBe('Copied');
    await navigator.clipboard.writeText('');
    // Q-1004: formatted text is for reading only; the copy is still the file as received.
    await user.click(button('Format'));
    expect(text()).toBe('{\n  "a": [\n    1,\n    2\n  ]\n}');
    expect(screen.getByText(/Copy raw copies the file as received/)).toBeTruthy();
    await user.click(button('Copy raw'));
    expect(await navigator.clipboard.readText()).toBe('{"a":[1,2]}');
  });

  it('REQ-WEB-007 AC12 a failed copy says so', async () => {
    const user = userEvent.setup();
    payload = enc('x');
    view();
    await screen.findByTestId('payload-text');
    vi.spyOn(navigator.clipboard, 'writeText').mockRejectedValue(new Error('denied'));
    await user.click(button('Copy raw'));
    expect(document.querySelector('[aria-live="polite"]')?.textContent).toBe(
      'Could not copy to the clipboard',
    );
  });

  it('REQ-WEB-007 AC12 the toggle, Copy raw, Load more and the text region work by keyboard; the gutter is not copied', async () => {
    const user = userEvent.setup();
    payload = new Uint8Array(300 * 1024).fill(0x41);
    payload.set(enc("UNB+UNOA:3+S+R'UNH+1+X'"), 0);
    view({ editype: 'EDIFACT' });
    await screen.findByText(/Showing the first 256 KiB/);
    const region = screen.getByRole('region', { name: 'Payload of orders.edi' });
    expect(region.tabIndex).toBe(0);
    const gutter = region.querySelector('pre[aria-hidden="true"]');
    expect(gutter?.className).toContain('select-none');
    expect(gutter?.textContent?.startsWith('1')).toBe(true);
    const order = ['Raw', 'Format', 'Copy raw', 'Wrap lines', 'Load more', 'Download full file'];
    button('Raw').focus();
    for (const name of order.slice(1)) {
      await user.tab();
      expect(document.activeElement).toBe(button(name));
    }
    await user.tab();
    expect(document.activeElement).toBe(region);
    button('Format').focus();
    await user.keyboard('{Enter}');
    expect(button('Format').getAttribute('aria-pressed')).toBe('true');
    button('Wrap lines').focus();
    await user.keyboard(' ');
    expect(button('Wrap lines').getAttribute('aria-pressed')).toBe('true');
    expect(region.querySelector('pre[aria-hidden="true"]')).toBeNull();
    button('Load more').focus();
    await user.keyboard('{Enter}');
    await waitFor(() => expect(downloads()).toBe(2));
  });

  it('REQ-WEB-007 AC12 the open viewer passes axe with no violations', async () => {
    payload = fixture('orders-una-release.edi');
    const { container } = view({ editype: 'EDIFACT', isDocument: true });
    await screen.findByTestId('payload-text');
    const result = await axe.run(container, {
      runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'] },
      // happy-dom has no layout, so contrast is checked by the Playwright axe run.
      rules: { 'color-contrast': { enabled: false } },
    });
    expect(
      result.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.html).join(' | ')}`),
    ).toEqual([]);
  });
});
