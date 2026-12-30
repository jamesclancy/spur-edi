// A small XML re-indenter for the payload viewer (WP-842, REQ-SEC-004). It tokenizes the text,
// never expands an entity, never fetches anything, and refuses any input with a DTD: those stay
// viewable raw. Element text is kept exactly as received; only whitespace-only text between tags
// is replaced by line breaks and indentation. Never throws.
import type { FormatResult } from './edi';
import { indent, Output, TOO_LARGE, work } from './limits';

type Token =
  | { kind: 'open'; name: string; raw: string }
  | { kind: 'close'; name: string; raw: string }
  | { kind: 'empty'; raw: string }
  | { kind: 'other'; raw: string }
  | { kind: 'text'; raw: string };

const DTD = /<!DOCTYPE|<!ENTITY/i;

class Malformed extends Error {}

/** The end of a tag starting at `from`, skipping `>` inside quoted attribute values. */
function tagEnd(text: string, from: number): number {
  let quote = '';
  for (let i = from; i < text.length; i++) {
    work.steps++;
    const ch = text.charAt(i);
    if (quote) {
      if (ch === quote) quote = '';
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '>') {
      return i;
    }
  }
  throw new Malformed();
}

function until(text: string, from: number, marker: string): number {
  const at = text.indexOf(marker, from);
  if (at === -1) throw new Malformed();
  return at + marker.length;
}

function nameOf(tag: string): string {
  return /^<\/?\s*([^\s/>]+)/.exec(tag)?.[1] ?? '';
}

function tokenize(text: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  while (i < text.length) {
    work.steps++;
    if (text.charAt(i) !== '<') {
      const next = text.indexOf('<', i);
      const end = next === -1 ? text.length : next;
      tokens.push({ kind: 'text', raw: text.slice(i, end) });
      i = end;
      continue;
    }
    let end: number;
    let token: Token;
    if (text.startsWith('<!--', i)) {
      end = until(text, i + 4, '-->');
      token = { kind: 'other', raw: text.slice(i, end) };
    } else if (text.startsWith('<![CDATA[', i)) {
      end = until(text, i + 9, ']]>');
      token = { kind: 'text', raw: text.slice(i, end) };
    } else if (text.startsWith('<?', i)) {
      end = until(text, i + 2, '?>');
      token = { kind: 'other', raw: text.slice(i, end) };
    } else {
      end = tagEnd(text, i + 1) + 1;
      const raw = text.slice(i, end);
      const name = nameOf(raw);
      if (name === '' || raw.startsWith('<!')) throw new Malformed();
      if (raw.startsWith('</')) token = { kind: 'close', name, raw };
      else if (raw.endsWith('/>')) token = { kind: 'empty', raw };
      else token = { kind: 'open', name, raw };
    }
    tokens.push(token);
    i = end;
  }
  return tokens;
}

/**
 * For each open tag, the index of its closing tag and whether it holds text that is not only
 * whitespace (mixed content). One pass with a stack, so deep nesting stays linear.
 */
function structure(tokens: Token[]): { close: Map<number, number>; inline: Set<number> } | string {
  const close = new Map<number, number>();
  const inline = new Set<number>();
  const stack: number[] = [];
  for (let i = 0; i < tokens.length; i++) {
    work.steps++;
    const token = tokens[i] as Token;
    if (token.kind === 'open') stack.push(i);
    else if (token.kind === 'text' && token.raw.trim() !== '' && stack.length > 0) {
      inline.add(stack.at(-1) as number);
    } else if (token.kind === 'close') {
      const at = stack.pop();
      const opened = at === undefined ? undefined : tokens[at];
      if (at === undefined || opened?.kind !== 'open' || opened.name !== token.name) {
        return `The closing tag ${token.name} does not match`;
      }
      close.set(at, i);
      // An empty element stays on one line too.
      if (i === at + 1) inline.add(at);
    }
  }
  return stack.length > 0 ? 'The XML is incomplete or malformed' : { close, inline };
}

export function formatXml(text: string): FormatResult {
  if (DTD.test(text)) return { ok: false, reason: 'DTDs are not formatted' };
  let tokens: Token[];
  try {
    tokens = tokenize(text);
  } catch {
    return { ok: false, reason: 'The XML is incomplete or malformed' };
  }
  const shape = structure(tokens);
  if (typeof shape === 'string') return { ok: false, reason: shape };
  const out = new Output(text.length);
  let depth = 0;
  let first = true;
  const line = (raw: string) => {
    const ok = out.push((first ? '' : '\n') + indent(depth) + raw);
    first = false;
    return ok;
  };
  for (let i = 0; i < tokens.length; i++) {
    work.steps++;
    const token = tokens[i] as Token;
    let ok = true;
    if (token.kind === 'open' && shape.inline.has(i)) {
      // Text content, mixed or not, is kept exactly as received, on the element's own line.
      const end = shape.close.get(i) as number;
      ok = line(
        tokens
          .slice(i, end + 1)
          .map((t) => t.raw)
          .join(''),
      );
      i = end;
    } else if (token.kind === 'open') {
      ok = line(token.raw);
      depth++;
    } else if (token.kind === 'close') {
      depth--;
      ok = line(token.raw);
    } else if (token.kind !== 'text' || token.raw.trim() !== '') {
      ok = line(token.raw);
    }
    if (!ok) return { ok: false, reason: TOO_LARGE };
  }
  return { ok: true, text: out.text() };
}
