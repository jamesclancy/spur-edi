// Graph to script (WP-830, from the WP-710 spike; span reuse WP-831). Prints a MappingGraph as a
// mapping module the existing compiler, sandbox and test bench accept unchanged. The output is
// deterministic, so printing the graph parsed from printed output gives the same text. Parentheses
// are added only where the context needs them (`Level` in model.ts). Given the source the graph was
// parsed from, the printer copies every unchanged step from it with the comments around it, and
// prints only changed and new steps in its own style (spike findings 3 and 4). No runtime
// dependency (Q-970).
import { layoutLines, layoutTail } from './layout.ts';
import {
  type BlockLayout,
  type Expr,
  hashSource,
  type Level,
  type MappingGraph,
  type MessageRef,
  type Step,
} from './model.ts';

const IDENTIFIER = /^[A-Za-z_$][\w$]*$/;

/**
 * A statement that starts with one of these would parse as a block, a declaration or a `let`
 * declaration, so an expression statement starting with one is printed in parentheses.
 */
const STATEMENT_START = /^(?:\{|function\b|class\b|async\s+function\b|let\s*\[)/;

/**
 * A statement starting with one of these may continue a previous statement that ended by
 * automatic semicolon insertion (`v = a` then `(b)` is `v = a(b)`).
 */
const CONTINUES = /^[([`+\-/*%<>=,.?:&|^]/;

export interface PrintOptions {
  /**
   * The source the graph was parsed from (WP-831). Steps that still have their span are copied
   * from it byte for byte with the comments around them, and the rest are printed in the
   * printer's style, indented to their block. A text other than the parsed one is ignored.
   */
  original?: string;
}

export function printMapping(graph: MappingGraph, options: PrintOptions = {}): string {
  const { original } = options;
  const layout = graph.layout;
  if (
    original !== undefined &&
    layout !== undefined &&
    layout.length === original.length &&
    layout.hash === hashSource(original)
  ) {
    // Every line the printer writes ends as the source's first line does (`\r\n` or `\n`).
    const nl = /\r?\n/.exec(original)?.[0] ?? '\n';
    const outer = `${nl}${closingIndent(original, layout.body) ?? '  '}`;
    return [
      graph.preamble,
      original.slice(layout.start, layout.body.open),
      block(graph.body, outer, original, layout.body),
      layoutTail(graph, original.slice(layout.body.close), layout.body.close),
    ].join('');
  }
  const [inn, ctx] = graph.params;
  return [
    `${graph.preamble}export default defineMapping({`,
    `  from: ${messageRef(graph.from)},`,
    `  to: ${messageRef(graph.to)},`,
    `  map(${inn}, ${ctx}) {${block(graph.body, '\n  ', null)}},`,
    '});',
    layoutLines(graph),
  ].join('\n');
}

/** One step as the printer writes it, at no indent (the canvas's step list shows it). */
export const printStep = (s: Step): string =>
  `${note(s.note, '\n').join('').slice(1)}${s.note === undefined ? '' : '\n'}${statement(s, '\n', null)}`;

const messageRef = (ref: MessageRef): string =>
  `{ editype: ${quote(ref.editype)}, messageType: ${quote(ref.messageType)} }`;

/**
 * The text of a block between its `{` and its `}`. `outer` is the line break and indent before the
 * block's `}` (the printer passes "line break and indent" for every line it starts). With the original source `src` and the block's layout, each step with a layout
 * brings the text around it (line break, comments above, indentation, comments after it on its
 * line), and the comments after the last statement stay before the `}`. A gap of spaces with no
 * line break is reused only between the two pieces it separated, so moving a step never joins it
 * to a line comment.
 */
function block(body: Step[], outer: string, src: string | null, layout?: BlockLayout): string {
  const line = blockLine(body, outer, src, layout);
  let out = '';
  /** Where the source text copied so far ends: the next original piece may follow on. */
  let after = layout && src !== null ? layout.open : null;
  /** Where in `out` a copied statement ended without `;` (automatic semicolon insertion). */
  let asiAt: number | null = null;
  for (const s of body) {
    const where = src !== null ? s.layout : undefined;
    let lead = libraryLead(s.note, line);
    if (src !== null && where) {
      const text = src.slice(where.lead, where.start);
      const fits = text.includes('\n') || where.lead === after;
      if (fits && commentsIn(text)?.join('\n') === (s.note ?? '')) lead = text;
    }
    const here = lineOf(lead, line);
    const copied = src !== null && where !== undefined && s.span !== undefined;
    const text = copied ? src.slice(s.span?.start, s.span?.end) : statement(s, here, src);
    if (asiAt !== null && CONTINUES.test(text)) out = `${out.slice(0, asiAt)};${out.slice(asiAt)}`;
    out += lead + text;
    asiAt = copied && where?.asi ? out.length : null;
    if (src !== null && where) {
      out += src.slice(where.end, where.trail);
      after = where.trail;
    } else after = null;
  }
  if (src !== null && layout) {
    const tail = src.slice(layout.tail, layout.close);
    if (tail.includes('\n') || after === layout.tail) return out + tail;
  }
  return `${out}${outer}`;
}

/** The line start for new steps of a block: that of its first step with a layout, else one more. */
function blockLine(body: Step[], outer: string, src: string | null, layout?: BlockLayout) {
  const nl = outer.startsWith('\r\n') ? '\r\n' : '\n';
  if (src !== null) {
    for (const s of body) {
      const known = s.layout ? indentOf(src.slice(s.layout.lead, s.layout.start)) : null;
      if (known !== null) return `${nl}${known}`;
    }
    const close = layout && closingIndent(src, layout);
    if (close !== undefined && close !== null)
      return `${nl}${close}${close.startsWith('\t') ? '\t' : '  '}`;
  }
  return `${outer}  `;
}

/** The line break and indent a lead ends with, or `fallback` when it ends on a line with code. */
function lineOf(lead: string, fallback: string): string {
  const indent = indentOf(lead);
  return indent === null ? fallback : `${fallback.startsWith('\r\n') ? '\r\n' : '\n'}${indent}`;
}

/** The whitespace after the last line break of `text`, or null when it has none or holds code. */
function indentOf(text: string): string | null {
  const i = text.lastIndexOf('\n');
  if (i < 0) return null;
  const rest = text.slice(i + 1);
  return /^[ \t]*$/.test(rest) ? rest : null;
}

/** The indent of the line holding a block's `}` in the source, or null. */
const closingIndent = (src: string, layout: BlockLayout): string | null =>
  indentOf(src.slice(layout.tail, layout.close));

/** The note's comments, each on a line of its own, then the line start for the statement. */
const libraryLead = (text: string | undefined, line: string): string =>
  `${note(text, line).join('')}${line}`;

/**
 * A note's comments, each after `line` (a line break and the indent); the inner lines of a
 * multi-line block comment keep their own indentation. A note that is not only comments is
 * re-indented line by line.
 */
function note(text: string | undefined, line: string): string[] {
  if (text === undefined) return [];
  const comments = commentsIn(text);
  if (comments === null) return text.split('\n').map((l) => `${line}${l.trim()}`);
  return comments.map((c) => `${line}${c}`);
}

/**
 * The comments in a text that holds only whitespace and comments, in order, or null when it holds
 * anything else (WP-831: a step's leading text is reused only while it holds exactly its note).
 */
function commentsIn(text: string): string[] | null {
  const out: string[] = [];
  let i = 0;
  while (i < text.length) {
    const c = text[i] as string;
    if (/\s/.test(c)) i += 1;
    else if (text.startsWith('//', i)) {
      const end = text.slice(i).search(/[\n\r\u2028\u2029]/);
      const stop = end < 0 ? text.length : i + end;
      out.push(text.slice(i, stop));
      i = stop;
    } else if (text.startsWith('/*', i)) {
      const end = text.indexOf('*/', i + 2);
      if (end < 0) return null;
      out.push(text.slice(i, end + 2));
      i = end + 2;
    } else return null;
  }
  return out;
}

/**
 * A statement whose lines start with `line` (a line break and the indent), without the first. `src` is passed on so that the
 * steps of a reprinted loop are still copied from the source.
 */
function statement(s: Step, line: string, src: string | null): string {
  switch (s.kind) {
    case 'bind':
      return `${s.mutable ? 'let' : 'const'} ${s.name} = ${at(s.value, 1, line)};`;
    case 'loop': {
      const head = src !== null ? s.layout?.head : undefined;
      if (head && s.layout) {
        // The head is unchanged (an edit of `item` or `over` drops it): only the body changed.
        return `${(src as string).slice(s.layout.start, head.open)}${block(s.body, line, src, head)}}`;
      }
      return `for (const ${s.item} of ${at(s.over, 1, line)}) {${block(s.body, line, src)}}`;
    }
    case 'guard':
      return `if (${expr(s.when, line)}) {${block([s.stop], line, null)}}`;
    case 'effect': {
      const text = expr(s.expr, line);
      return `${STATEMENT_START.test(text) ? `(${text})` : text};`;
    }
    case 'return':
      return `return${s.value === null ? '' : ` ${expr(s.value, line)}`};`;
    case 'continue':
      return 'continue;';
    case 'code':
      return `${s.text}${s.semicolon ? ';' : ''}`;
  }
}

function expr(e: Expr, line: string): string {
  switch (e.kind) {
    case 'lit':
      return literal(e);
    case 'ref':
      return e.path.join('.');
    case 'call': {
      const args = e.args.map((a) => at(a, 1, line)).join(', ');
      if (e.target === null) return `${e.method}(${args})`;
      return `${at(e.target, 4, line)}${e.optional ? '?.' : '.'}${e.method}(${args})`;
    }
    case 'object': {
      if (e.fields.length === 0) return '{}';
      const inner = `${line}  `;
      const fields = e.fields.map(
        (f) =>
          `${inner}${IDENTIFIER.test(f.key) ? f.key : quote(f.key)}: ${at(f.value, 1, inner)},`,
      );
      return `{${fields.join('')}${line}}`;
    }
    case 'array':
      return `[${e.items.map((i) => at(i, 1, line)).join(', ')}]`;
    case 'not':
      return `!${at(e.operand, 3, line)}`;
    case 'template':
      return `\`${e.parts.map((p, i) => (i === 0 ? p : `\${${expr(e.values[i - 1] as Expr, line)}}${p}`)).join('')}\``;
    case 'binary':
      return `${at(e.left, 3, line)} ${e.op} ${at(e.right, 3, line)}`;
    case 'code':
      return e.text;
  }
}

/** The precedence of a printed expression (`Level` in model.ts). */
function levelOf(e: Expr): Level {
  switch (e.kind) {
    case 'code':
      return e.level;
    case 'binary':
      return 2;
    case 'not':
    case 'object':
      return 3;
    case 'lit':
      // `1.toFixed()` does not parse; `(1).toFixed()` does.
      return typeof e.value === 'number' ? 3 : 4;
    default:
      return 4;
  }
}

/**
 * `e` where the grammar needs at least precedence `min`, in parentheses when it binds looser:
 * 4 for a call target, 3 for an operand (so nested binaries are always grouped), 1 for an
 * argument, element, field value, initialiser or loop source.
 */
function at(e: Expr, min: Level, line: string): string {
  const text = expr(e, line);
  return levelOf(e) < min ? `(${text})` : text;
}

/** The printer's own spelling of a literal value. */
export const spell = (value: string | number | boolean | null): string =>
  typeof value === 'string' ? quote(value) : String(value);

/** A literal as written (`0x10`, `"x"`) while that still means its value, else as spelled. */
function literal(e: Extract<Expr, { kind: 'lit' }>): string {
  if (e.raw === undefined) return spell(e.value);
  const means =
    typeof e.value === 'number'
      ? NUMBER.test(e.raw) && Number(e.raw.replace(/_/g, '')) === e.value
      : typeof e.value === 'string' && stringValue(e.raw) === e.value;
  return means ? e.raw : spell(e.value);
}

/** A numeric literal without sign: decimal, `.5`, `1.`, exponent, hex, octal, binary. */
const NUMBER =
  /^(?:(?:\d[\d_]*(?:\.[\d_]*)?|\.\d[\d_]*)(?:[eE][+-]?\d[\d_]*)?|0[xX][\da-fA-F_]+|0[oO][0-7_]+|0[bB][01_]+)$/;

const ESCAPES: Record<string, string> = {
  n: '\n',
  r: '\r',
  t: '\t',
  b: '\b',
  f: '\f',
  v: '\v',
  '\n': '',
  '\u2028': '',
  '\u2029': '',
};

/**
 * The value of a quoted string literal, or of a template literal with no escapes, or null for
 * anything else (including legacy octal escapes), so a stale `raw` is never printed.
 */
function stringValue(raw: string): string | null {
  const q = raw[0];
  if (raw.length < 2 || raw.at(-1) !== q) return null;
  const body = raw.slice(1, -1);
  if (q === '`') return /[`\\\r]|\$\{/.test(body) ? null : body;
  if (q !== "'" && q !== '"') return null;
  let out = '';
  for (let i = 0; i < body.length; i++) {
    const c = body[i] as string;
    if (c === q || c === '\n' || c === '\r') return null;
    if (c !== '\\') {
      out += c;
      continue;
    }
    i += 1;
    const n = body[i];
    if (n === undefined || /[1-9]/.test(n) || (n === '0' && /\d/.test(body[i + 1] ?? ''))) {
      return null;
    }
    const hex =
      n === 'x' ? /^[\da-fA-F]{2}/ : n === 'u' ? /^(?:[\da-fA-F]{4}|\{[\da-fA-F]+\})/ : null;
    if (hex) {
      const digits = hex.exec(body.slice(i + 1))?.[0];
      if (digits === undefined) return null;
      const code = Number.parseInt(digits.replace(/[{}]/g, ''), 16);
      if (code > 0x10ffff) return null;
      out += String.fromCodePoint(code);
      i += digits.length;
    } else if (n === '\r') {
      if (body[i + 1] === '\n') i += 1;
    } else out += n === '0' ? '\0' : (ESCAPES[n] ?? n);
  }
  return out;
}

/**
 * A single-quoted string literal with the same value. Line breaks, other control characters and
 * surrogate halves are escaped, so a lone surrogate survives a UTF-8 round trip of the source.
 */
function quote(value: string): string {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are escaped here
  return `'${value.replace(/[\\'\u0000-\u001f\u007f\u2028\u2029\ud800-\udfff]/g, (c) => {
    switch (c) {
      case '\\':
      case "'":
        return `\\${c}`;
      case '\n':
        return '\\n';
      case '\r':
        return '\\r';
      case '\t':
        return '\\t';
      default:
        return `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`;
    }
  })}'`;
}
