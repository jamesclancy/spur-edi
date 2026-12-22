// Path and field string literals in mapping source (WP-511, Q-230). TypeScript shows no
// documentation for string-literal paths, so the studio's Monaco providers find the literal under
// the cursor here, decide from the receiver whether it belongs to the `from` or the `to` message
// type, and look it up in WP-206's documentation. A small text scan, not a parser: it follows the
// shapes section 10 uses (`map(inn, ctx)`, `ctx.newDoc()`, `const x = doc.one(…)`,
// `for (const x of doc.all(…))` and call chains such as `out.add('lines').add('line')`).

export type Side = 'from' | 'to';

export interface LiteralContext {
  kind: 'path' | 'field';
  side: Side;
  /** The literal's whole text, without quotes. */
  text: string;
  /** The text from the literal's start up to the cursor. */
  prefix: string;
  /** Offsets of the literal's text in the source (without quotes); `end` is exclusive. */
  start: number;
  end: number;
  /** For a field: the record path its receiver selects, or '' when unknown. */
  recordPath: string;
}

interface Resolved {
  side: Side;
  kind: 'doc' | 'node';
  path: string;
}

const DOC_PATH_METHODS = new Set([
  'one',
  'all',
  'count',
  'value',
  'require',
  'decimal',
  'add',
  'set',
  'remove',
]);
const NODE_PATH_METHODS = new Set(['one', 'all', 'add']);
const NODE_RETURNING = new Set(['one', 'all', 'add', 'set']);
const MAX_DEPTH = 8;

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** The string literal whose text contains `offset` on its line (an open literal ends there). */
function literalSpan(source: string, offset: number): { start: number; end: number } | null {
  const lineStart = source.lastIndexOf('\n', offset - 1) + 1;
  const nl = source.indexOf('\n', offset);
  const lineEnd = nl < 0 ? source.length : nl;
  let i = lineStart;
  while (i < lineEnd) {
    const ch = source[i];
    if (ch === '/' && source[i + 1] === '/') return null;
    if (ch !== "'" && ch !== '"') {
      i += 1;
      continue;
    }
    let j = i + 1;
    while (j < lineEnd && source[j] !== ch) j += source[j] === '\\' ? 2 : 1;
    const start = i + 1;
    const end = Math.min(j, lineEnd);
    if (offset >= start && offset <= end) return { start, end };
    i = j + 1;
  }
  return null;
}

/** The index of the `(` matching the `)` at `close`, or -1. Skips string literals. */
function openParen(text: string, close: number): number {
  let depth = 0;
  for (let i = close; i >= 0; i -= 1) {
    const ch = text[i];
    if (ch === "'" || ch === '"') {
      const q = ch;
      i -= 1;
      while (i >= 0 && (text[i] !== q || text[i - 1] === '\\')) i -= 1;
      continue;
    }
    if (ch === ')') depth += 1;
    else if (ch === '(') {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

const firstLiteral = (args: string) => /^\s*(['"])((?:\\.|(?!\1).)*)\1/.exec(args)?.[2];

/** Where the identifier `name` was bound before `limit`: a map parameter, const or for-of. */
function resolveName(source: string, name: string, limit: number, depth: number): Resolved | null {
  const head = source.slice(0, limit);
  const n = escapeRe(name);
  const patterns: [RegExp, (m: RegExpExecArray) => Resolved | null][] = [
    [
      new RegExp(`\\bmap\\s*(?::\\s*(?:function\\s*)?)?\\(\\s*${n}\\b`, 'g'),
      () => ({ side: 'from', kind: 'doc', path: '' }),
    ],
    [
      new RegExp(`\\b(?:const|let|var)\\s+${n}\\s*(?::[^=]+)?=\\s*([^;\\n]+)`, 'g'),
      (m) => resolveExpr(source, (m[1] ?? '').trim(), m.index, depth + 1),
    ],
    [
      new RegExp(`\\bfor\\s*\\(\\s*(?:const|let|var)\\s+${n}\\s+of\\s+([^\\n]+)`, 'g'),
      (m) => {
        const text = m[1] ?? '';
        const close = closingOfFor(text);
        return close < 0
          ? null
          : resolveExpr(source, text.slice(0, close).trim(), m.index, depth + 1);
      },
    ],
  ];
  let best: { index: number; resolve: () => Resolved | null } | null = null;
  for (const [re, make] of patterns) {
    for (let m = re.exec(head); m; m = re.exec(head)) {
      const found = m;
      if (!best || found.index > best.index)
        best = { index: found.index, resolve: () => make(found) };
    }
  }
  return best ? best.resolve() : null;
}

/** In `x of y.all('A')) {`, the index of the `)` that closes the for header. */
function closingOfFor(text: string): number {
  let depth = 0;
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] === '(') depth += 1;
    else if (text[i] === ')') {
      if (depth === 0) return i;
      depth -= 1;
    }
  }
  return -1;
}

/** What an expression evaluates to: a document or a node, of which side, at which path. */
function resolveExpr(source: string, expr: string, limit: number, depth: number): Resolved | null {
  if (depth > MAX_DEPTH) return null;
  const text = expr.replace(/[\s!?]+$/, '');
  if (text.endsWith(')')) {
    const close = text.length - 1;
    const open = openParen(text, close);
    if (open < 0) return null;
    const call = /\.\s*(\w+)\s*$/.exec(text.slice(0, open));
    if (!call) return null;
    const method = call[1] ?? '';
    const receiverText = text.slice(0, call.index);
    if (method === 'newDoc') return { side: 'to', kind: 'doc', path: '' };
    const receiver = resolveExpr(source, receiverText, limit, depth + 1);
    if (!receiver || !NODE_RETURNING.has(method)) return null;
    if (receiver.kind === 'node' && method === 'set') return receiver;
    const path = firstLiteral(text.slice(open + 1, close));
    return path === undefined ? null : { side: receiver.side, kind: 'node', path };
  }
  const name = /(?:^|[^\w$.])([A-Za-z_$][\w$]*)$/.exec(text)?.[1];
  return name ? resolveName(source, name, limit, depth) : null;
}

/**
 * The path or field literal at `offset` in a Doc or DocNode call, with the side and the record
 * path of its receiver; null when the cursor is not in such a literal.
 */
export function literalAt(source: string, offset: number): LiteralContext | null {
  const span = literalSpan(source, offset);
  if (!span) return null;
  const quote = span.start - 1;
  const before = source.slice(0, quote);
  const text = source.slice(span.start, span.end);
  const prefix = source.slice(span.start, offset);
  const base = { text, prefix, start: span.start, end: span.end };

  // Second argument of value/require/decimal: a field of the record the first one selects.
  const second = /\.\s*(value|require|decimal)\s*\(\s*(['"])((?:\\.|(?!\2).)*)\2\s*,\s*$/.exec(
    before,
  );
  if (second) {
    const receiver = resolveExpr(source, before.slice(0, second.index), quote, 0);
    return { ...base, kind: 'field', side: receiver?.side ?? 'from', recordPath: second[3] ?? '' };
  }
  const first = /\.\s*(\w+)\s*\(\s*$/.exec(before);
  if (!first) return null;
  const method = first[1] ?? '';
  const receiver = resolveExpr(source, before.slice(0, first.index), quote, 0);
  const side = receiver?.side ?? 'from';
  if (receiver?.kind === 'node' || (!receiver && method === 'get')) {
    if (NODE_PATH_METHODS.has(method)) return { ...base, kind: 'path', side, recordPath: '' };
    if (method === 'get' || method === 'set') {
      return { ...base, kind: 'field', side, recordPath: receiver?.path ?? '' };
    }
    return null;
  }
  return DOC_PATH_METHODS.has(method) ? { ...base, kind: 'path', side, recordPath: '' } : null;
}
