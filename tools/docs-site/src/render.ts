import { Lexer, Parser, Renderer, type Token, type Tokens } from 'marked';
import { Slugger } from './slug.ts';

/** One heading of a page, with its anchor. */
export interface Heading {
  depth: number;
  text: string;
  slug: string;
}

/**
 * A link found in a page. `page` links point at another guide page (`path` relative to the guide
 * root, with an optional anchor); `anchor` links point into the same page; `external` links are
 * listed, never fetched; `dropped` links had a scheme that is not allowed and render as text;
 * `planned` links point at a page marked planned (WP-901b) and render as text until it is written.
 * `landing` links point at the landing page the console serves beside the guide (WP-1004).
 */
export type LinkRef =
  | { kind: 'page'; line: number; target: string; path: string; anchor?: string }
  | { kind: 'anchor'; line: number; target: string; anchor: string }
  | { kind: 'external'; line: number; target: string }
  | { kind: 'dropped'; line: number; target: string }
  | { kind: 'planned'; line: number; target: string; path: string }
  | { kind: 'landing'; line: number; target: string }
  | { kind: 'invalid'; line: number; target: string; reason: string };

export interface RenderedPage {
  /** Source path relative to the guide root, e.g. `channels/index.md`. */
  source: string;
  /** Output path relative to the site root, e.g. `channels/index.html`. */
  output: string;
  title: string;
  headings: Heading[];
  /** Every anchor of the page in document order: heading slugs and table cell anchors. */
  anchors: string[];
  links: LinkRef[];
  /** The page body as HTML, without the surrounding layout. */
  body: string;
  problems: string[];
}

/**
 * An explicit anchor (WP-903): `{#id}` at the end of a heading or the start of a table cell. The
 * generated reference uses it for stable anchors per channel direction, field and error code.
 */
const ANCHOR_ID = '([A-Za-z0-9][A-Za-z0-9_-]*)';
const HEADING_ANCHOR = new RegExp(`\\s*\\{#${ANCHOR_ID}\\}\\s*$`);
const CELL_ANCHOR = new RegExp(`^\\{#${ANCHOR_ID}\\}\\s*`);

/** Removes a matched marker from the last (heading) or first (cell) text token. */
function stripMarker(tokens: Token[], at: 'first' | 'last', pattern: RegExp): string | undefined {
  const token = at === 'first' ? tokens[0] : tokens[tokens.length - 1];
  if (token?.type !== 'text') return undefined;
  const text = token as Tokens.Text;
  const match = pattern.exec(text.text);
  if (match === null) return undefined;
  text.text = text.text.replace(pattern, '');
  text.raw = text.raw.replace(pattern, '');
  return match[1];
}

const SAFE_SCHEMES = new Set(['http:', 'https:', 'mailto:']);

/**
 * The landing page beside the guide: the console serves the guide under `/docs` and the landing page
 * under `/welcome` (WP-1004). A guide page may link it only by this relative path from the site
 * root, never with an anchor. // SPEC-Q-1160
 */
export const LANDING_PAGE = '../welcome/index.html';

/** The relative href from `source` (a guide page) to the landing page. */
export function landingHref(source: string): string {
  return `${'../'.repeat(source.split('/').length - 1)}${LANDING_PAGE}`;
}

export function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** `a/b.md` becomes `a/b.html`. */
export function outputPath(source: string): string {
  return source.replace(/\.md$/, '.html');
}

/** Normalises `rel` against the directory of `from` (both relative to the guide root). */
export function resolveRelative(from: string, rel: string): string | undefined {
  const parts = from.split('/').slice(0, -1);
  for (const part of rel.split('/')) {
    if (part === '' || part === '.') continue;
    if (part === '..') {
      if (parts.length === 0) return undefined;
      parts.pop();
    } else {
      parts.push(part);
    }
  }
  return parts.join('/');
}

function plainText(tokens: Token[] | undefined): string {
  if (tokens === undefined) return '';
  return tokens
    .map((token) => {
      if ('tokens' in token && Array.isArray(token.tokens)) return plainText(token.tokens);
      return 'text' in token && typeof token.text === 'string' ? token.text : '';
    })
    .join('');
}

function decodeHref(href: string): string {
  try {
    return decodeURI(href);
  } catch {
    return href;
  }
}

/** Classifies one link target and, for a page link, works out the href to render. */
function classify(
  source: string,
  target: string,
  line: number,
  planned: ReadonlySet<string>,
  landing: boolean,
): { ref: LinkRef; href?: string } {
  const trimmed = target.trim();
  if (landing && trimmed === landingHref(source)) {
    return { ref: { kind: 'landing', line, target }, href: trimmed };
  }
  if (trimmed.startsWith('#')) {
    const anchor = decodeHref(trimmed.slice(1));
    return { ref: { kind: 'anchor', line, target, anchor }, href: trimmed };
  }
  // Control characters and whitespace inside a scheme are a known way to smuggle `javascript:`.
  const compact = [...trimmed].filter((ch) => ch > ' ' && ch !== '\u007f').join('');
  const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(compact);
  if (scheme !== null) {
    const name = `${scheme[1]?.toLowerCase()}:`;
    if (SAFE_SCHEMES.has(name)) return { ref: { kind: 'external', line, target }, href: trimmed };
    return { ref: { kind: 'dropped', line, target } };
  }
  if (trimmed.startsWith('//')) return { ref: { kind: 'external', line, target }, href: trimmed };
  if (trimmed.startsWith('/')) {
    return {
      ref: {
        kind: 'invalid',
        line,
        target,
        reason: 'absolute paths are not allowed; link relatively',
      },
    };
  }
  const hashAt = trimmed.indexOf('#');
  const rawPath = hashAt === -1 ? trimmed : trimmed.slice(0, hashAt);
  const anchor = hashAt === -1 ? undefined : decodeHref(trimmed.slice(hashAt + 1));
  const relPath = decodeHref(rawPath.split('?')[0] ?? '');
  if (!relPath.endsWith('.md')) {
    return { ref: { kind: 'invalid', line, target, reason: 'not a guide page (.md)' } };
  }
  const path = resolveRelative(source, relPath);
  if (path === undefined) {
    return { ref: { kind: 'invalid', line, target, reason: 'leaves the guide' } };
  }
  if (planned.has(path)) return { ref: { kind: 'planned', line, target, path } };
  const href = `${rawPath.replace(/\.md$/, '.html')}${hashAt === -1 ? '' : trimmed.slice(hashAt)}`;
  const ref: LinkRef =
    anchor === undefined
      ? { kind: 'page', line, target, path }
      : { kind: 'page', line, target, path, anchor };
  return { ref, href };
}

function lineAt(text: string, offset: number): number {
  let line = 1;
  for (let i = 0; i < offset && i < text.length; i += 1) if (text[i] === '\n') line += 1;
  return line;
}

class GuideRenderer extends Renderer {
  private readonly slugs: WeakMap<Token, string>;
  private readonly hrefs: WeakMap<Token, string | undefined>;
  private readonly cellAnchors: WeakMap<Tokens.TableCell, string>;

  constructor(
    slugs: WeakMap<Token, string>,
    hrefs: WeakMap<Token, string | undefined>,
    cellAnchors: WeakMap<Tokens.TableCell, string>,
  ) {
    super();
    this.slugs = slugs;
    this.hrefs = hrefs;
    this.cellAnchors = cellAnchors;
  }

  override tablecell(token: Tokens.TableCell): string {
    const id = this.cellAnchors.get(token);
    const html = super.tablecell(token);
    if (id === undefined) return html;
    return html.replace(/^(<t[dh][^>]*>)/, `$1<span id="${escapeHtml(id)}"></span>`);
  }

  override heading(token: Tokens.Heading): string {
    const id = this.slugs.get(token) ?? '';
    const inner = this.parser.parseInline(token.tokens);
    return `<h${token.depth} id="${escapeHtml(id)}">${inner}</h${token.depth}>\n`;
  }

  override code(token: Tokens.Code): string {
    const lang = /^[\w-]+/.exec(token.lang ?? '')?.[0];
    const cls = lang === undefined ? '' : ` class="language-${escapeHtml(lang)}"`;
    const text = token.text.replace(/\n$/, '');
    return `<pre><code${cls}>${escapeHtml(text)}\n</code></pre>\n`;
  }

  override html(token: Tokens.HTML | Tokens.Tag): string {
    const escaped = escapeHtml(token.text);
    return 'block' in token && token.block ? `<p>${escaped.trimEnd()}</p>\n` : escaped;
  }

  override link(token: Tokens.Link): string {
    const inner = this.parser.parseInline(token.tokens);
    const href = this.hrefs.get(token);
    if (href === undefined) return inner;
    const title = token.title ? ` title="${escapeHtml(token.title)}"` : '';
    return `<a href="${escapeHtml(href)}"${title}>${inner}</a>`;
  }

  /** Images render as links: the site copies no assets and makes no request beyond its pages. */
  override image(token: Tokens.Image): string {
    const label = escapeHtml(token.text || token.href);
    const href = this.hrefs.get(token);
    if (href === undefined) return label;
    return `<a href="${escapeHtml(href)}">${label}</a>`;
  }
}

/**
 * Options for rendering. `planned` holds guide pages marked planned (WP-901b): links to them render
 * as their text. A landing page fragment (WP-1001) has no h1 of its own, and its guide links point
 * at the built guide under `pageHrefPrefix` (such as `../docs/`).
 */
export interface RenderOptions {
  planned?: ReadonlySet<string>;
  fragment?: boolean;
  pageHrefPrefix?: string;
}

/** Renders one guide page and collects its headings and links. */
export function renderPage(
  source: string,
  markdown: string,
  options: RenderOptions = {},
): RenderedPage {
  const tokens = new Lexer({ gfm: true }).lex(markdown);
  const slugger = new Slugger();
  const slugs = new WeakMap<Token, string>();
  const hrefs = new WeakMap<Token, string | undefined>();
  const cellAnchors = new WeakMap<Tokens.TableCell, string>();
  const headings: Heading[] = [];
  const anchors: string[] = [];
  const links: LinkRef[] = [];
  const problems: string[] = [];
  let cursor = 0;

  const locate = (raw: string): number => {
    let at = markdown.indexOf(raw, cursor);
    if (at === -1) at = markdown.indexOf(raw);
    if (at === -1) return lineAt(markdown, cursor);
    cursor = at + 1;
    return lineAt(markdown, at);
  };

  const visit = (list: Token[]): void => {
    for (const token of list) {
      if (token.type === 'heading') {
        const heading = token as Tokens.Heading;
        const line = locate(heading.raw);
        const explicit = stripMarker(heading.tokens, 'last', HEADING_ANCHOR);
        const text = plainText(heading.tokens).trim();
        if (explicit !== undefined && !slugger.claim(explicit)) {
          problems.push(`${source}:${line}: anchor #${explicit} is used more than once`);
        }
        const slug = explicit ?? slugger.slug(text);
        slugs.set(token, slug);
        headings.push({ depth: heading.depth, text, slug });
        anchors.push(slug);
        if (heading.depth === 1 && headings.length > 1 && options.fragment !== true) {
          problems.push(`${source}:${line}: a page has one h1, as its first heading`);
        }
      }
      if (token.type === 'link' || token.type === 'image') {
        const link = token as Tokens.Link | Tokens.Image;
        const line = locate(link.raw);
        // Only a guide page's link, not an image or a landing fragment, may point at the landing page.
        const landing = token.type === 'link' && options.fragment !== true;
        const { ref, href } = classify(
          source,
          link.href,
          line,
          options.planned ?? new Set(),
          landing,
        );
        links.push(ref);
        const prefix = ref.kind === 'page' ? (options.pageHrefPrefix ?? '') : '';
        hrefs.set(token, href === undefined ? undefined : prefix + href);
      }
      visitChildren(token);
    }
  };

  const visitChildren = (token: Token): void => {
    if (token.type === 'table') {
      const table = token as Tokens.Table;
      locate(table.raw);
      for (const cell of table.header) visit(cell.tokens);
      for (const row of table.rows) {
        for (const cell of row) {
          const id = stripMarker(cell.tokens, 'first', CELL_ANCHOR);
          if (id !== undefined) {
            const line = locate(`{#${id}}`);
            if (!slugger.claim(id)) {
              problems.push(`${source}:${line}: anchor #${id} is used more than once`);
            }
            cellAnchors.set(cell, id);
            anchors.push(id);
          }
          visit(cell.tokens);
        }
      }
    } else if (token.type === 'list') {
      visit((token as Tokens.List).items);
    } else if ('tokens' in token && Array.isArray(token.tokens)) {
      visit(token.tokens);
    }
  };

  visit(tokens);

  const first = headings[0];
  if (options.fragment !== true && (first === undefined || first.depth !== 1)) {
    problems.push(`${source}:1: a page starts with one h1 heading`);
  }
  const renderer = new GuideRenderer(slugs, hrefs, cellAnchors);
  const body = new Parser({ gfm: true, renderer }).parse(tokens);
  return {
    source,
    output: outputPath(source),
    title: first?.depth === 1 ? first.text : source,
    headings,
    anchors,
    links,
    body,
    problems,
  };
}
