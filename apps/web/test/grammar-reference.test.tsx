// @vitest-environment happy-dom
import type { Role } from '@spur/ui';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { fetchCodeList, GrammarReference } from '../src/components/grammars/grammar-reference';
import { TenantProviders } from '../src/components/providers';
import {
  codeListsUsed,
  meaningsOf,
  referenceBody,
  referenceDocument,
  referenceFilename,
} from '../src/lib/grammars/reference';
import {
  buildGrammarTree,
  type GrammarTreeModel,
  resolveLayers,
  type TreeField,
  type TreeNode,
} from '../src/lib/grammars/tree';
import { OVERLAY_ID, overlayGrammar, packGrammar } from './fixtures/grammars';

vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const tree = (): GrammarTreeModel => {
  const result = resolveLayers([overlayGrammar, packGrammar]);
  if (!result.ok) throw new Error(result.message);
  return buildGrammarTree(result);
};

const dom = (html: string): Document => new DOMParser().parseFromString(html, 'text/html');

/** Every structure node and field key of the model, in structure order. */
function modelKeys(model: GrammarTreeModel): string[] {
  const out: string[] = [];
  const fields = (fs: readonly TreeField[]) => {
    for (const f of fs) {
      out.push(f.key);
      fields(f.children);
    }
  };
  const nodes = (ns: readonly TreeNode[]) => {
    for (const n of ns) {
      out.push(n.key);
      fields(n.fields);
      nodes(n.children);
    }
  };
  nodes(model.nodes);
  return out;
}

const badgeText = (badges: TreeNode['badges']) =>
  badges.map((b) => `${b.keys.join(', ')} · ${b.label}`);

describe('grammar reference page generator (WP-516 AC9, AC10)', () => {
  it('REQ-GRM-019 reference page lists every node and field of the merged structure in order', () => {
    const model = tree();
    const doc = dom(referenceBody(model));
    const keys = [...doc.querySelectorAll('[data-key]')].map((e) => e.getAttribute('data-key'));
    expect(keys).toEqual(modelKeys(model));
    expect(keys).toContain('structure:SG2/NAD');
    expect(keys).toContain('field:BGM/C002.1001');
    // The overlay replaced SG2 whole: its LOC is gone.
    expect(keys.some((k) => k?.startsWith('structure:SG2/LOC'))).toBe(false);
    const top = [...doc.querySelectorAll('article > section > h2')].map(
      (h) => h.querySelector('code')?.textContent,
    );
    expect(top).toEqual(['UNH', 'BGM', 'DTM', 'SG2', 'SG25', 'UNS', 'UNT']);
  });

  it('REQ-GRM-017 reference page shows the same documentation and layers as the tree model', () => {
    const model = tree();
    const doc = dom(referenceBody(model, { editype: 'edifact' }));
    expect(doc.querySelector('h1')?.textContent).toBe('Globex purchase order');
    expect(doc.querySelector('header .ref-meta')?.textContent).toBe('edifact · ORDERS_GLOBEX v2');
    for (const node of model.index.values()) {
      const el = doc.querySelector(`section[data-key="${node.key}"]`);
      expect(el, node.key).not.toBeNull();
      const own = el?.querySelector(':scope > .ref-badges');
      const shown = [...(own?.querySelectorAll('li') ?? [])].map((li) => li.textContent);
      expect(shown, node.key).toEqual(badgeText(node.badges));
    }
    const uns = doc.querySelector('section[data-key="structure:UNS"]');
    expect(uns?.querySelector(':scope > .ref-notes')?.textContent).toBe(
      'Notes: Globex always sends S.',
    );
    expect(uns?.textContent).toContain('description, notes · Overlay ORDERS_GLOBEX v2');
    const bgm1004 = doc.querySelector('tr[data-key="field:BGM/1004"]');
    const cells = [...(bgm1004?.children ?? [])].map((c) => c.textContent);
    expect(cells.slice(0, 6)).toEqual(['1004', expect.any(String), 'AN', '..35', 'required', '']);
    const code = doc.querySelector('tr[data-key="field:BGM/C002.1001"]');
    expect(code?.children[0]?.textContent).toBe('C002.1001');
    expect(code?.children[5]?.textContent).toBe('edifact_1001');
  });

  it('REQ-GRM-019 fields list the meanings of their code list when given', () => {
    const model = tree();
    expect(codeListsUsed(model)).toContain('edifact_3035');
    const meanings = meaningsOf([
      { key: 'BY', values: { meaning: 'Buying party' } },
      { key: 'SU', values: { name: 'Selling party' } },
      { key: 'XX', values: null },
    ]);
    expect(meanings).toEqual([
      { code: 'BY', meaning: 'Buying party' },
      { code: 'SU', meaning: 'Selling party' },
      { code: 'XX', meaning: '' },
    ]);
    const doc = dom(
      referenceBody(model, { codeLists: new Map([['edifact_3035', { entries: meanings }]]) }),
    );
    const row = doc.querySelector('tr[data-key="field:NAD/3035"]');
    const items = [...(row?.querySelectorAll('.ref-codes li') ?? [])].map((li) => li.textContent);
    expect(items).toEqual(['BY Buying party', 'SU Selling party', 'XX ']);
  });

  it('REQ-GRM-015 a <script> or javascript: link in a description is neither executed nor linked', () => {
    const html = referenceDocument(tree());
    const doc = dom(html);
    expect(doc.querySelector('script')).toBeNull();
    for (const a of doc.querySelectorAll('a')) {
      expect(a.getAttribute('href')).toMatch(/^(https?:|mailto:)/);
    }
    expect(html).not.toMatch(/href="\s*javascript:/i);
    // The hostile text is shown as text.
    expect(doc.querySelector('section[data-key="structure:UNS"]')?.textContent).toContain(
      'Globex note <script>window.',
    );
  });

  it('REQ-GRM-019 the download is one self-contained HTML file with the page content', () => {
    const model = tree();
    const html = referenceDocument(model, { editype: 'edifact' });
    expect(html.startsWith('<!DOCTYPE html>')).toBe(true);
    expect(html).toContain(referenceBody(model, { editype: 'edifact' }));
    // No external scripts, styles, images, frames or fetches.
    expect(html).not.toMatch(/<script|<link|<img|<iframe|<object|<embed|\ssrc=|@import|url\(/i);
    const doc = dom(html);
    expect(
      doc.querySelector('meta[http-equiv="Content-Security-Policy"]')?.getAttribute('content'),
    ).toBe("default-src 'none'; style-src 'unsafe-inline'");
    expect(doc.title).toBe('Globex purchase order (ORDERS_GLOBEX v2)');
    expect(referenceFilename(model)).toBe('ORDERS_GLOBEX-v2-reference.html');
  });

  it('REQ-GRM-019 the reference of a shared pack documents the pack itself', () => {
    const result = resolveLayers([packGrammar]);
    if (!result.ok) throw new Error(result.message);
    const model = buildGrammarTree(result);
    const doc = dom(referenceBody(model));
    expect(doc.querySelector('h1')?.textContent).toBe(model.root.title);
    expect(doc.querySelector('section[data-key="structure:SG2"]')).not.toBeNull();
    expect(doc.body.textContent).toContain('Base pack ORDERS_D96A v1');
    expect(referenceFilename({ ...model, root: { ...model.root, messageType: 'a/b c' } })).toBe(
      'a_b_c-v1-reference.html',
    );
  });
});

describe('grammar reference page (WP-516 AC9, AC10)', () => {
  it('REQ-GRM-019 the page renders the generated reference with code meanings and downloads it', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init: RequestInit) => {
        const { operationName } = JSON.parse(String(init.body)) as { operationName: string };
        const data = {
          GrammarEditor: { grammar: overlayGrammar },
          ReferenceCodeLists: { codeLists: [{ id: 'cl-1', code: 'edifact_3035' }] },
          ReferenceCodeListEntries: {
            codeList: {
              code: 'edifact_3035',
              entries: {
                pageInfo: { hasNextPage: false, endCursor: null },
                edges: [{ node: { key: 'BY', values: { meaning: 'Buying party' } } }],
              },
            },
          },
        }[operationName];
        return new Response(JSON.stringify({ data }), {
          headers: { 'content-type': 'application/json' },
        });
      }),
    );
    const blobs: Blob[] = [];
    const create = vi.fn((b: Blob) => {
      blobs.push(b);
      return 'blob:reference';
    });
    vi.stubGlobal('URL', Object.assign(URL, { createObjectURL: create, revokeObjectURL: vi.fn() }));
    const clicked: { href: string; download: string }[] = [];
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (
      this: HTMLAnchorElement,
    ) {
      clicked.push({ href: this.href, download: this.download });
    });
    const viewer: Role = 'VIEWER';
    render(
      <TenantProviders tenant="acme" role={viewer}>
        <GrammarReference id={OVERLAY_ID} />
      </TenantProviders>,
    );
    await screen.findByRole('heading', { level: 1, name: 'Globex purchase order' });
    const page = screen.getByTestId('grammar-reference');
    await waitFor(() =>
      expect(page.querySelector('.ref-codes')?.textContent).toBe('BY Buying party'),
    );
    expect(page.querySelector('script')).toBeNull();
    await userEvent.setup().click(screen.getByRole('button', { name: 'Download' }));
    expect(clicked).toEqual([
      { href: 'blob:reference', download: 'ORDERS_GLOBEX-v2-reference.html' },
    ]);
    const file = await (blobs[0] as Blob).text();
    expect(dom(file).querySelector('article')?.outerHTML).toBe(page.innerHTML);
    expect(file.startsWith('<!DOCTYPE html>')).toBe(true);
  });
});

/** A fetch stub serving one code list of `total` entries in pages of 200 by `after` cursor. */
function stubCodeListPages(total: number) {
  const seen: (string | null)[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (_url: string, init: RequestInit) => {
      const { variables } = JSON.parse(String(init.body)) as {
        variables: { after?: string | null };
      };
      const after = variables.after ?? null;
      seen.push(after);
      const start = after ? Number(after) : 0;
      const end = Math.min(start + 200, total);
      const edges = Array.from({ length: end - start }, (_, i) => ({
        node: { key: `C${start + i}`, values: { meaning: `Meaning ${start + i}` } },
      }));
      const data = {
        codeList: {
          code: 'edifact_1001',
          entries: {
            pageInfo: { hasNextPage: end < total, endCursor: end < total ? String(end) : null },
            edges,
          },
        },
      };
      return new Response(JSON.stringify({ data }), {
        headers: { 'content-type': 'application/json' },
      });
    }),
  );
  return seen;
}

describe('code meanings past one page (WP-516 AC9 review)', () => {
  it('REQ-GRM-019 a code list of more than 200 entries is read to the end', async () => {
    const seen = stubCodeListPages(450);
    const list = await fetchCodeList('acme', 'cl-1');
    if (!list) throw new Error('no list');
    expect(seen).toEqual([null, '200', '400']);
    expect(list.meanings.truncated).toBeUndefined();
    expect(list.meanings.entries).toHaveLength(450);
    expect(list.meanings.entries.at(-1)).toEqual({ code: 'C449', meaning: 'Meaning 449' });
    const doc = dom(
      referenceDocument(tree(), { codeLists: new Map([['edifact_1001', list.meanings]]) }),
    );
    const row = doc.querySelector('tr[data-key="field:BGM/C002.1001"]');
    expect(row?.querySelectorAll('.ref-codes li')).toHaveLength(450);
    expect(row?.querySelector('.ref-truncated')).toBeNull();
  });

  it('REQ-GRM-019 a list cut by the safety cap says so on the page and in the file', async () => {
    stubCodeListPages(450);
    const list = await fetchCodeList('acme', 'cl-1', 2);
    if (!list) throw new Error('no list');
    expect(list.meanings).toMatchObject({ truncated: true });
    expect(list.meanings.entries).toHaveLength(400);
    const options = { codeLists: new Map([['edifact_1001', list.meanings]]) };
    for (const html of [referenceBody(tree(), options), referenceDocument(tree(), options)]) {
      expect(dom(html).querySelector('.ref-truncated')?.textContent).toBe(
        'Only the first 400 codes of edifact_1001 are shown; the list is longer.',
      );
    }
  });
});

const EVIL = `"><script>window.__pwned=3</script>' onmouseover="window.__pwned=4" </table>`;

/** A hand-built tree model whose every identifier and label is hostile. */
function hostileTree(): GrammarTreeModel {
  const badge = {
    layer: `edifact/${EVIL}@1` as never,
    label: `Overlay ${EVIL}`,
    keys: ['title' as const],
  };
  const field: TreeField = {
    key: `field:${EVIL}/${EVIL}`,
    id: EVIL,
    title: EVIL,
    type: EVIL,
    length: EVIL,
    usage: EVIL,
    codes: EVIL,
    example: EVIL,
    notes: EVIL,
    seeAlso: [EVIL, 'javascript:alert(1)'],
    deprecated: EVIL,
    badges: [badge],
    children: [],
  };
  const node: TreeNode = {
    key: `structure:${EVIL}`,
    id: EVIL,
    title: EVIL,
    usage: EVIL,
    description: EVIL,
    kind: 'record',
    occurs: EVIL,
    badges: [badge],
    fields: [field],
    children: [],
  };
  return {
    root: { key: 'grammar', id: EVIL, title: EVIL, messageType: EVIL, version: 1, badges: [badge] },
    nodes: [node],
    index: new Map([[node.key, node]]),
  };
}

describe('hostile identifiers (WP-516 AC10 review)', () => {
  it('REQ-GRM-015 hostile ids, titles, labels and code meanings come out escaped in the page and file', () => {
    const model = hostileTree();
    const options = {
      editype: EVIL,
      codeLists: new Map([[EVIL, { entries: [{ code: EVIL, meaning: EVIL }], truncated: true }]]),
    };
    const body = referenceBody(model, options);
    const file = referenceDocument(model, options);
    for (const html of [body, file]) {
      const doc = dom(html);
      expect(doc.querySelector('script')).toBeNull();
      // No attribute other than the generator's own appears anywhere.
      const allowed = new Set([
        'class',
        'data-key',
        'data-layer',
        'data-message-type',
        'aria-labelledby',
        'aria-label',
        'id',
        'scope',
        'href',
        'rel',
        'http-equiv',
        'content',
        'charset',
        'name',
        'lang',
        'style',
      ]);
      for (const el of doc.querySelectorAll('*')) {
        for (const attr of el.getAttributeNames()) expect(allowed, attr).toContain(attr);
        expect(el.getAttribute('onmouseover')).toBeNull();
      }
      for (const a of doc.querySelectorAll('a'))
        expect(a.getAttribute('href')).toMatch(/^https?:|^mailto:/);
      // Structure unchanged: one node section, one table with one row, one badge per place.
      const article = doc.querySelector('article');
      expect(article?.getAttribute('data-message-type')).toBe(EVIL);
      expect(article?.querySelectorAll('section')).toHaveLength(1);
      expect(article?.querySelectorAll('table')).toHaveLength(1);
      expect(article?.querySelectorAll('tbody tr')).toHaveLength(1);
      expect(doc.querySelector('section')?.getAttribute('data-key')).toBe(`structure:${EVIL}`);
      expect(doc.querySelector('tr')?.parentElement?.tagName).toBe('THEAD');
      expect(doc.querySelector('tbody tr')?.getAttribute('data-key')).toBe(`field:${EVIL}/${EVIL}`);
      const layers = [...doc.querySelectorAll('[data-layer]')].map((e) =>
        e.getAttribute('data-layer'),
      );
      expect(layers).toEqual(Array(3).fill(`edifact/${EVIL}@1`));
      expect(doc.querySelector('.ref-badges li')?.textContent).toBe(`title · Overlay ${EVIL}`);
      expect(doc.querySelector('h1')?.textContent).toBe(EVIL);
      expect(doc.querySelector('.ref-codes li')?.textContent).toBe(`${EVIL} ${EVIL}`);
      expect(doc.querySelector('.ref-truncated')?.textContent).toContain(EVIL);
      expect(doc.querySelector('tbody th')?.textContent).toBe(EVIL);
    }
    expect(dom(file).querySelectorAll('head > *').length).toBe(5);
    expect(dom(file).title).toBe(`${EVIL} (${EVIL} v1)`);
  });
});
