// Grammar reference page (WP-516, REQ-GRM-019): one pure function from the tree preview model to
// HTML, so the in-app page and the downloaded file are the same text. Every value is escaped and
// descriptions go through the sanitised Markdown model (REQ-GRM-015), so nothing from a grammar is
// ever interpreted as HTML. The file is self-contained: inline styles, no scripts, no requests.
import { escapeHtml, markdownToHtml, safeHref } from '@spur/ui';
import type { DocBadge, GrammarTreeModel, TreeField, TreeNode } from './tree';

/** One code and its meaning, from the code list a field names in `codes`. */
export interface CodeMeaning {
  code: string;
  meaning: string;
}

/** A code list's meanings; `truncated` when the safety cap stopped reading before the end. */
export interface CodeListMeanings {
  entries: readonly CodeMeaning[];
  truncated?: boolean;
}

export interface ReferenceOptions {
  /** Lower-case editype, such as `edifact`, shown under the title. */
  editype?: string;
  /** Code meanings by code list code; fields whose list is missing show only its name. */
  codeLists?: ReadonlyMap<string, CodeListMeanings>;
}

/**
 * Styles for the page and the file. Colours follow the console's theme tokens when present and fall
 * back to the light values in the downloaded file. Print shows only the reference.
 */
export const REFERENCE_CSS = `
.spur-reference { color: var(--spur-fg, #0f172a); font: 14px/1.5 system-ui, sans-serif; }
.spur-reference h1 { font-size: 1.5rem; font-weight: 600; margin: 0 0 .25rem; }
.spur-reference h2, .spur-reference h3, .spur-reference h4, .spur-reference h5,
.spur-reference h6 { font-size: 1.05rem; font-weight: 600; margin: 0 0 .25rem; }
.spur-reference p { margin: .25rem 0; }
.spur-reference a { color: var(--spur-accent, #1d4ed8); text-decoration: underline; }
.spur-reference code, .spur-reference pre { font-family: ui-monospace, monospace; }
.spur-reference pre { background: var(--spur-muted, #e2e8f0); padding: .5rem; overflow-x: auto; }
.spur-reference .md-heading { font-weight: 600; }
.spur-reference .ref-meta { color: var(--spur-fg-muted, #475569); font-size: .85rem; }
.spur-reference .ref-node { border-left: 2px solid var(--spur-border, #94a3b8);
  margin: 1rem 0 0; padding-left: .75rem; break-inside: avoid-page; }
.spur-reference .ref-badges { display: flex; flex-wrap: wrap; gap: .25rem; margin: .25rem 0;
  padding: 0; list-style: none; }
.spur-reference .ref-badges li { background: var(--spur-muted, #e2e8f0);
  border: 1px solid var(--spur-border, #94a3b8); border-radius: 4px; font-size: .75rem;
  padding: 0 .375rem; }
.spur-reference table { border-collapse: collapse; margin: .5rem 0; width: 100%; }
.spur-reference caption { text-align: left; font-weight: 600; }
.spur-reference th, .spur-reference td { border: 1px solid var(--spur-border, #94a3b8);
  padding: .25rem .375rem; text-align: left; vertical-align: top; }
.spur-reference thead { display: table-header-group; }
.spur-reference tr { break-inside: avoid; }
@media print {
  body * { visibility: hidden; }
  .spur-reference, .spur-reference * { visibility: visible; }
  .spur-reference { position: absolute; left: 0; top: 0; width: 100%; color: #000; }
  .spur-reference a { color: #000; }
}
`;

const esc = escapeHtml;

function badgesHtml(badges: readonly DocBadge[]): string {
  if (badges.length === 0) return '';
  const items = badges
    .map((b) => `<li data-layer="${esc(b.layer)}">${esc(`${b.keys.join(', ')} · ${b.label}`)}</li>`)
    .join('');
  return `<ul class="ref-badges" aria-label="Documentation layers">${items}</ul>`;
}

function seeAlsoHtml(links: readonly string[]): string {
  const items = links.map((raw) => {
    const href = safeHref(raw);
    return href
      ? `<a href="${esc(href)}" rel="noopener noreferrer nofollow">${esc(raw)}</a>`
      : esc(raw);
  });
  return `<p>See also: ${items.join(', ')}</p>`;
}

type Docs = Omit<TreeNode, 'kind' | 'occurs' | 'fields' | 'children'>;

/** Description, example, notes, links, deprecation and layers, in that order. */
function docsHtml(node: Docs): string {
  return [
    node.description !== undefined &&
      `<div class="ref-description">${markdownToHtml(node.description)}</div>`,
    node.example !== undefined && `<p>Example: <code>${esc(node.example)}</code></p>`,
    node.notes !== undefined && `<p class="ref-notes">Notes: ${esc(node.notes)}</p>`,
    node.seeAlso?.length && seeAlsoHtml(node.seeAlso),
    node.deprecated !== undefined && `<p>Deprecated: ${esc(node.deprecated)}</p>`,
    badgesHtml(node.badges),
  ]
    .filter(Boolean)
    .join('');
}

function codesHtml(list: string, options: ReferenceOptions): string {
  const meanings = options.codeLists?.get(list);
  if (!meanings?.entries.length) return '';
  const rows = meanings.entries.map(
    (m) => `<li><code>${esc(m.code)}</code> ${esc(m.meaning)}</li>`,
  );
  const cut = meanings.truncated
    ? `<p class="ref-truncated">Only the first ${meanings.entries.length} codes of ${esc(list)} are shown; the list is longer.</p>`
    : '';
  return `<p>Codes in ${esc(list)}:</p><ul class="ref-codes">${rows.join('')}</ul>${cut}`;
}

function fieldRows(
  fields: readonly TreeField[],
  prefix: string,
  options: ReferenceOptions,
): string {
  return fields
    .map((f) => {
      const id = `${prefix}${f.id}`;
      const cells = [
        `<th scope="row"><code>${esc(id)}</code></th>`,
        `<td>${esc(f.title ?? '')}</td>`,
        `<td>${esc(f.type ?? '')}</td>`,
        `<td>${esc(f.length ?? '')}</td>`,
        `<td>${esc(f.usage ?? '')}</td>`,
        `<td>${f.codes ? esc(f.codes) : ''}</td>`,
        `<td>${docsHtml(f)}${f.codes ? codesHtml(f.codes, options) : ''}</td>`,
      ];
      const row = `<tr data-key="${esc(f.key)}">${cells.join('')}</tr>`;
      return row + fieldRows(f.children, `${id}.`, options);
    })
    .join('');
}

function fieldsTable(node: TreeNode, options: ReferenceOptions): string {
  if (node.fields.length === 0) return '';
  const head = ['Field', 'Title', 'Type', 'Length', 'Usage', 'Code list', 'Documentation']
    .map((h) => `<th scope="col">${h}</th>`)
    .join('');
  return (
    `<table><caption>Fields of ${esc(node.id)}</caption><thead><tr>${head}</tr></thead>` +
    `<tbody>${fieldRows(node.fields, '', options)}</tbody></table>`
  );
}

/** The reference as an `<article>`, for the page and inside the downloaded file. */
export function referenceBody(tree: GrammarTreeModel, options: ReferenceOptions = {}): string {
  let n = 0;
  const node = (t: TreeNode, depth: number): string => {
    n += 1;
    const level = Math.min(depth + 1, 6);
    const hid = `ref-node-${n}`;
    const meta = [t.kind, `occurs ${t.occurs}`, t.usage && `usage ${t.usage}`]
      .filter(Boolean)
      .join(' · ');
    return (
      `<section class="ref-node" data-key="${esc(t.key)}" aria-labelledby="${hid}">` +
      `<h${level} id="${hid}"><code>${esc(t.id)}</code>${t.title ? ` ${esc(t.title)}` : ''}</h${level}>` +
      `<p class="ref-meta">${esc(meta)}</p>${docsHtml(t)}${fieldsTable(t, options)}` +
      `${t.children.map((c) => node(c, depth + 1)).join('')}</section>`
    );
  };
  const { root } = tree;
  const meta = [options.editype, `${root.messageType} v${root.version}`]
    .filter(Boolean)
    .join(' · ');
  return (
    `<article class="spur-reference" data-message-type="${esc(root.messageType)}">` +
    `<header><h1>${esc(root.title ?? root.messageType)}</h1><p class="ref-meta">${esc(meta)}</p>` +
    `${docsHtml(root)}</header>${tree.nodes.map((t) => node(t, 1)).join('')}</article>`
  );
}

/**
 * The downloadable file: one HTML document with the same body and inline styles. Its CSP forbids
 * scripts and every request, so even a missed escape could not run or fetch anything.
 */
export function referenceDocument(tree: GrammarTreeModel, options: ReferenceOptions = {}): string {
  const title = `${tree.root.title ?? tree.root.messageType} (${tree.root.messageType} v${tree.root.version})`;
  return (
    '<!DOCTYPE html><html lang="en"><head><meta charset="utf-8">' +
    `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">` +
    '<meta name="viewport" content="width=device-width, initial-scale=1">' +
    `<title>${esc(title)}</title><style>${REFERENCE_CSS}</style></head>` +
    `<body style="background:#fff;margin:1.5rem">${referenceBody(tree, options)}</body></html>`
  );
}

/** `ORDERS_GLOBEX-v2-reference.html`: the message type and grammar version. */
export function referenceFilename(tree: GrammarTreeModel): string {
  const safe = tree.root.messageType.replace(/[^A-Za-z0-9_.-]/g, '_');
  return `${safe}-v${tree.root.version}-reference.html`;
}

/**
 * Code meanings from code list entries: the `meaning` column (Q-031), else the first text value.
 */
export function meaningsOf(entries: readonly { key: string; values: unknown }[]): CodeMeaning[] {
  return entries.map(({ key, values }) => {
    const row =
      typeof values === 'object' && values !== null ? (values as Record<string, unknown>) : {};
    const text =
      typeof row.meaning === 'string'
        ? row.meaning
        : (Object.values(row).find((v): v is string => typeof v === 'string') ?? '');
    return { code: key, meaning: text };
  });
}

/** The code list codes the grammar's fields name, in first-use order. */
export function codeListsUsed(tree: GrammarTreeModel): string[] {
  const out = new Set<string>();
  const fields = (fs: readonly TreeField[]) => {
    for (const f of fs) {
      if (f.codes) out.add(f.codes);
      fields(f.children);
    }
  };
  const nodes = (ns: readonly TreeNode[]) => {
    for (const n of ns) {
      fields(n.fields);
      nodes(n.children);
    }
  };
  nodes(tree.nodes);
  return [...out];
}
