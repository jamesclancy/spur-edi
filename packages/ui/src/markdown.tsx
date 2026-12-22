// Sanitised Markdown for grammar documentation (REQ-GRM-015). Safe by construction: the source is
// parsed into a small block and inline model and rendered as React elements, so no HTML in the
// source is ever interpreted. Links keep only http, https and mailto targets.
import type { ReactNode } from 'react';
import { cn } from './cn.ts';

/** Descriptions are Markdown up to 4,000 characters (REQ-GRM-015); longer text is cut. */
export const MARKDOWN_MAX_LENGTH = 4000;

export type Inline =
  | { t: 'text'; v: string }
  | { t: 'code'; v: string }
  | { t: 'strong'; c: Inline[] }
  | { t: 'em'; c: Inline[] }
  | { t: 'link'; href: string; c: Inline[] };

export type Block =
  | { t: 'p'; c: Inline[] }
  | { t: 'heading'; c: Inline[] }
  | { t: 'pre'; v: string }
  | { t: 'ul' | 'ol'; items: Inline[][] };

const SAFE_SCHEME = /^(https?:\/\/|mailto:)/i;

/** The link target if it is http, https or mailto; null for anything else (javascript:, data:). */
export function safeHref(raw: string): string | null {
  const href = raw.trim();
  // Control characters and whitespace inside a scheme are a classic filter bypass.
  for (const ch of href) {
    const code = ch.charCodeAt(0);
    if (code < 0x20 || code === 0x7f || /\s/.test(ch)) return null;
  }
  return SAFE_SCHEME.test(href) ? href : null;
}

function findClosing(src: string, from: number, marker: string): number {
  const end = src.indexOf(marker, from);
  return end > from ? end : -1;
}

/** Parses inline Markdown: code spans, strong, emphasis, links and autolinks. */
export function parseInline(src: string): Inline[] {
  const out: Inline[] = [];
  let text = '';
  const flush = () => {
    if (text) out.push({ t: 'text', v: text });
    text = '';
  };
  let i = 0;
  while (i < src.length) {
    const ch = src[i] as string;
    if (ch === '\\' && i + 1 < src.length && /[\\`*_[\]()<>#-]/.test(src[i + 1] as string)) {
      text += src[i + 1];
      i += 2;
      continue;
    }
    if (ch === '`') {
      const end = findClosing(src, i + 1, '`');
      if (end > 0) {
        flush();
        out.push({ t: 'code', v: src.slice(i + 1, end) });
        i = end + 1;
        continue;
      }
    }
    if ((ch === '*' || ch === '_') && src[i + 1] === ch) {
      const end = findClosing(src, i + 2, ch + ch);
      if (end > 0) {
        flush();
        out.push({ t: 'strong', c: parseInline(src.slice(i + 2, end)) });
        i = end + 2;
        continue;
      }
    }
    if (ch === '*' || ch === '_') {
      const end = findClosing(src, i + 1, ch);
      if (end > 0 && src[i + 1] !== ' ') {
        flush();
        out.push({ t: 'em', c: parseInline(src.slice(i + 1, end)) });
        i = end + 1;
        continue;
      }
    }
    if (ch === '[') {
      const close = src.indexOf('](', i + 1);
      const paren = close > 0 ? src.indexOf(')', close + 2) : -1;
      if (close > 0 && paren > 0) {
        // Allow one level of balanced parentheses in the target, as in `javascript:alert(1)`.
        let end = paren;
        const inner = src.slice(close + 2, paren);
        if (inner.includes('(') && src[paren + 1] === ')') end = paren + 1;
        flush();
        const label = parseInline(src.slice(i + 1, close));
        const href = safeHref(src.slice(close + 2, end));
        out.push(href ? { t: 'link', href, c: label } : { t: 'em', c: label });
        i = end + 1;
        continue;
      }
    }
    if (ch === '<') {
      const end = src.indexOf('>', i + 1);
      const href = end > 0 ? safeHref(src.slice(i + 1, end)) : null;
      if (href) {
        flush();
        out.push({ t: 'link', href, c: [{ t: 'text', v: href }] });
        i = end + 1;
        continue;
      }
    }
    text += ch;
    i += 1;
  }
  flush();
  return out;
}

const LIST_ITEM = /^\s*(?:([-*+])|(\d+)[.)])\s+(.*)$/;

/** Parses block Markdown: paragraphs, headings, bullet and numbered lists, fenced code. */
export function parseMarkdown(source: string): Block[] {
  const capped =
    source.length > MARKDOWN_MAX_LENGTH ? `${source.slice(0, MARKDOWN_MAX_LENGTH)}…` : source;
  const lines = capped.replace(/\r\n?/g, '\n').split('\n');
  const blocks: Block[] = [];
  let para: string[] = [];
  const endPara = () => {
    if (para.length) blocks.push({ t: 'p', c: parseInline(para.join(' ')) });
    para = [];
  };
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] as string;
    if (/^\s*```/.test(line)) {
      endPara();
      const code: string[] = [];
      for (i += 1; i < lines.length && !/^\s*```/.test(lines[i] as string); i += 1) {
        code.push(lines[i] as string);
      }
      blocks.push({ t: 'pre', v: code.join('\n') });
      continue;
    }
    if (line.trim() === '') {
      endPara();
      continue;
    }
    const heading = /^#{1,6}\s+(.*)$/.exec(line);
    if (heading) {
      endPara();
      blocks.push({ t: 'heading', c: parseInline(heading[1] as string) });
      continue;
    }
    const item = LIST_ITEM.exec(line);
    if (item) {
      endPara();
      const kind: 'ul' | 'ol' = item[1] ? 'ul' : 'ol';
      const last = blocks.at(-1);
      let list: Extract<Block, { items: Inline[][] }>;
      if (last && last.t === kind) list = last;
      else {
        list = { t: kind, items: [] };
        blocks.push(list);
      }
      list.items.push(parseInline(item[3] as string));
      continue;
    }
    para.push(line.trim());
  }
  endPara();
  return blocks;
}

const HTML_ESCAPES: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};

/** Escapes text for HTML element content and quoted attribute values. */
export function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (ch) => HTML_ESCAPES[ch] as string);
}

function inlineHtml(nodes: Inline[]): string {
  return nodes
    .map((n) => {
      switch (n.t) {
        case 'text':
          return escapeHtml(n.v);
        case 'code':
          return `<code>${escapeHtml(n.v)}</code>`;
        case 'strong':
          return `<strong>${inlineHtml(n.c)}</strong>`;
        case 'em':
          return `<em>${inlineHtml(n.c)}</em>`;
        case 'link':
          return `<a href="${escapeHtml(n.href)}" rel="noopener noreferrer nofollow">${inlineHtml(n.c)}</a>`;
      }
      return '';
    })
    .join('');
}

/**
 * The same sanitised model as `Markdown`, as an HTML string for generated pages such as the
 * grammar reference page (REQ-GRM-019). Every text is escaped, so no HTML in the source survives.
 */
export function markdownToHtml(source: string): string {
  return parseMarkdown(source)
    .map((b) => {
      switch (b.t) {
        case 'p':
          return `<p>${inlineHtml(b.c)}</p>`;
        case 'heading':
          return `<p class="md-heading">${inlineHtml(b.c)}</p>`;
        case 'pre':
          return `<pre>${escapeHtml(b.v)}</pre>`;
        default:
          return `<${b.t}>${b.items.map((item) => `<li>${inlineHtml(item)}</li>`).join('')}</${b.t}>`;
      }
    })
    .join('');
}

function renderInline(nodes: Inline[]): ReactNode[] {
  return nodes.map((n, i) => {
    switch (n.t) {
      case 'text':
        return n.v;
      case 'code':
        // biome-ignore lint/suspicious/noArrayIndexKey: inline nodes are static and never reorder.
        return <code key={i}>{n.v}</code>;
      case 'strong':
        // biome-ignore lint/suspicious/noArrayIndexKey: as above.
        return <strong key={i}>{renderInline(n.c)}</strong>;
      case 'em':
        // biome-ignore lint/suspicious/noArrayIndexKey: as above.
        return <em key={i}>{renderInline(n.c)}</em>;
      case 'link':
        return (
          // biome-ignore lint/suspicious/noArrayIndexKey: as above.
          <a key={i} href={n.href} rel="noopener noreferrer nofollow" className="underline">
            {renderInline(n.c)}
          </a>
        );
    }
    return null;
  });
}

/** Renders grammar documentation Markdown without ever interpreting HTML (REQ-GRM-015). */
export function Markdown({ source, className }: { source: string; className?: string }) {
  return (
    <div className={cn('flex flex-col gap-1', className)}>
      {parseMarkdown(source).map((b, i) => {
        switch (b.t) {
          case 'p':
            // biome-ignore lint/suspicious/noArrayIndexKey: blocks are static and never reorder.
            return <p key={i}>{renderInline(b.c)}</p>;
          case 'heading':
            return (
              // biome-ignore lint/suspicious/noArrayIndexKey: as above.
              <p key={i} className="font-semibold">
                {renderInline(b.c)}
              </p>
            );
          case 'pre':
            return (
              // biome-ignore lint/suspicious/noArrayIndexKey: as above.
              <pre key={i} className="overflow-x-auto rounded bg-muted p-2 text-xs">
                {b.v}
              </pre>
            );
          default: {
            const List = b.t;
            return (
              // biome-ignore lint/suspicious/noArrayIndexKey: as above.
              <List key={i} className={b.t === 'ul' ? 'list-disc pl-5' : 'list-decimal pl-5'}>
                {b.items.map((item, j) => (
                  // biome-ignore lint/suspicious/noArrayIndexKey: as above.
                  <li key={j}>{renderInline(item)}</li>
                ))}
              </List>
            );
          }
        }
      })}
    </div>
  );
}
