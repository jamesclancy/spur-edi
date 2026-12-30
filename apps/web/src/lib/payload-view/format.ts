// The payload viewer's Format toggle (WP-842, REQ-WEB-017): one formatter per kind, chosen from
// the artifact's editype or by sniffing. Pure functions on decoded text; nothing is evaluated and
// nothing is turned into markup. Every entry point returns a result and never throws.
import { type FormatResult, formatEdifact, formatTradacoms, formatX12 } from './edi';
import { indent, Output, TOO_LARGE, work } from './limits';
import { formatXml } from './xml';

export type { FormatResult } from './edi';

export type ViewKind = 'edifact' | 'x12' | 'tradacoms' | 'json' | 'xml' | 'csv' | 'text';

/** The CSV table shows at most this many rows. */
export const MAX_TABLE_ROWS = 1000;
/** A CSV wider than this is shown as received: rows are padded to the widest one. */
export const MAX_TABLE_COLUMNS = 200;
/** The table shows at most this many cells; wide tables show fewer rows. */
export const MAX_TABLE_CELLS = 50_000;

export type Formatted =
  | { ok: true; kind: 'text'; text: string }
  | { ok: true; kind: 'table'; rows: string[][]; totalRows: number }
  | { ok: false; reason: string };

export const AS_RECEIVED = 'This format is shown as received';

const BY_EDITYPE: Readonly<Record<string, ViewKind>> = {
  EDIFACT: 'edifact',
  X12: 'x12',
  TRADACOMS: 'tradacoms',
  JSON: 'json',
  XML: 'xml',
  CSV: 'csv',
  FIXED: 'text',
  IDOC: 'text',
};

/** The formatter for an artifact: its editype, else a sniff of the first characters. */
export function viewKind(editype: string | null | undefined, text: string): ViewKind {
  const known = editype ? BY_EDITYPE[editype.toUpperCase()] : undefined;
  if (known) return known;
  const head = text.trimStart().slice(0, 4);
  if (head.startsWith('UNA') || head.startsWith('UNB')) return 'edifact';
  if (head.startsWith('ISA')) return 'x12';
  if (head.startsWith('STX=')) return 'tradacoms';
  if (head.startsWith('{') || head.startsWith('[')) return 'json';
  if (head.startsWith('<')) return 'xml';
  return 'text';
}

/**
 * Re-indents JSON by scanning its tokens, after `JSON.parse` has checked it is valid. Number and
 * string literals are copied as written, so a long number is never rounded.
 */
export function formatJson(text: string): FormatResult {
  try {
    JSON.parse(text);
  } catch (error) {
    const detail = error instanceof Error ? `: ${error.message}` : '';
    return { ok: false, reason: `This is not valid JSON${detail}` };
  }
  const out = new Output(text.length);
  let depth = 0;
  const newline = () => `\n${indent(depth)}`;
  for (let i = 0; i < text.length; i++) {
    work.steps++;
    const ch = text.charAt(i);
    let piece = '';
    if (ch === '"') {
      let end = i + 1;
      while (end < text.length && text.charAt(end) !== '"') {
        work.steps++;
        end += text.charAt(end) === '\\' ? 2 : 1;
      }
      piece = text.slice(i, end + 1);
      i = end;
    } else if (ch === '{' || ch === '[') {
      const close = ch === '{' ? '}' : ']';
      let next = i + 1;
      while (/\s/.test(text.charAt(next))) {
        work.steps++;
        next++;
      }
      if (text.charAt(next) === close) {
        piece = ch + close;
        i = next;
      } else {
        depth++;
        piece = ch + newline();
      }
    } else if (ch === '}' || ch === ']') {
      depth--;
      piece = newline() + ch;
    } else if (ch === ',') {
      piece = `,${newline()}`;
    } else if (ch === ':') {
      piece = ': ';
    } else if (!/\s/.test(ch)) {
      piece = ch;
    }
    if (piece !== '' && !out.push(piece)) return { ok: false, reason: TOO_LARGE };
  }
  return { ok: true, text: out.text() };
}

/** The most frequent of `, ; TAB |` outside quotes on the first line; comma by default. */
export function csvDelimiter(text: string): string {
  const counts = new Map<string, number>([
    [',', 0],
    [';', 0],
    ['\t', 0],
    ['|', 0],
  ]);
  let quoted = false;
  for (const ch of text.slice(0, 4096)) {
    if (ch === '"') quoted = !quoted;
    else if (!quoted && (ch === '\n' || ch === '\r')) break;
    else if (!quoted && counts.has(ch)) counts.set(ch, (counts.get(ch) ?? 0) + 1);
  }
  let best = ',';
  for (const [ch, n] of counts) if (n > (counts.get(best) ?? 0)) best = ch;
  return best;
}

/** RFC 4180 rows: quoted fields may hold the delimiter, quotes ("") and line breaks. */
export function parseCsv(text: string, delimiter = csvDelimiter(text)): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    work.steps++;
    const ch = text.charAt(i);
    if (quoted) {
      if (ch === '"' && text.charAt(i + 1) === '"') {
        field += '"';
        i++;
      } else if (ch === '"') quoted = false;
      else field += ch;
    } else if (ch === '"' && field === '') {
      quoted = true;
    } else if (ch === delimiter) {
      row.push(field);
      field = '';
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text.charAt(i + 1) === '\n') i++;
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
    } else {
      field += ch;
    }
  }
  if (field !== '' || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

/** Formats `text` as `kind`. Fixed-width, IDoc and unknown text are shown as received. */
export function formatPayload(kind: ViewKind, text: string): Formatted {
  try {
    if (kind === 'csv') {
      const rows = parseCsv(text);
      const width = rows.reduce((n, r) => Math.max(n, r.length), 0);
      if (width > MAX_TABLE_COLUMNS) {
        return {
          ok: false,
          reason: `This CSV has ${width.toLocaleString('en-US')} columns, more than a table shows, so it is shown as received`,
        };
      }
      const shown = Math.min(MAX_TABLE_ROWS, Math.floor(MAX_TABLE_CELLS / Math.max(width, 1)));
      return { ok: true, kind: 'table', rows: rows.slice(0, shown), totalRows: rows.length };
    }
    const result: FormatResult =
      kind === 'edifact'
        ? formatEdifact(text)
        : kind === 'x12'
          ? formatX12(text)
          : kind === 'tradacoms'
            ? formatTradacoms(text)
            : kind === 'json'
              ? formatJson(text)
              : kind === 'xml'
                ? formatXml(text)
                : { ok: false, reason: AS_RECEIVED };
    return result.ok ? { ok: true, kind: 'text', text: result.text } : result;
  } catch {
    return { ok: false, reason: 'This payload could not be formatted' };
  }
}
