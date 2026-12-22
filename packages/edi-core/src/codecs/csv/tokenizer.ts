// The CSV tokenizer (REQ-GRM-005): a state machine over the decoded text that yields one line of
// cells at a time, so records stream into the structure engine. RFC 4180 quoting: a field that
// starts with the quote character runs to the next quote not doubled, and may hold delimiters,
// doubled quotes and line breaks. LF and CRLF end a line; a bare CR is text.
import type { IssueLog } from '../issue-log.ts';
import type { ByteCounter } from './bytes.ts';

/** One line of cells, with where it starts in the source. */
export interface CsvLine {
  readonly cells: string[];
  /** 1-based line number of the line's first character. */
  readonly line: number;
  /** 0-based byte offset of the line's first character. */
  readonly offset: number;
}

export interface CsvTokenizerOptions {
  readonly delimiter: string;
  readonly quote: string;
}

/** Length of the line break at `i` (2 for CRLF, 1 for LF), or 0 when there is none. */
function breakAt(text: string, i: number): number {
  const c = text[i];
  if (c === '\n') return 1;
  if (c === '\r' && text[i + 1] === '\n') return 2;
  return 0;
}

/**
 * LF count of `text[from, to)`, for line numbers inside quoted fields. The scan stops at `to`, so
 * the calls for one quoted field cost time linear in its length (REQ-GRM-005).
 */
function countLines(text: string, from: number, to: number): number {
  let n = 0;
  for (let i = from; i < to; i++) if (text.charCodeAt(i) === 10) n++;
  return n;
}

/**
 * Yields the lines of `text`; syntax problems go to `issues` as `PARSE_SYNTAX` with line number
 * and byte offset (REQ-GRM-004). Blank lines are skipped (SPEC-Q-158 point 5).
 */
export function* tokenizeCsv(
  text: string,
  options: CsvTokenizerOptions,
  bytes: ByteCounter,
  issues: IssueLog,
): Generator<CsvLine> {
  const { delimiter, quote } = options;
  const n = text.length;
  /** Reports a syntax problem; one that `stops` reading is kept past the issue cap (Q-183). */
  const syntax = (message: string, line: number, index: number, stops = false): void => {
    const issue = {
      code: 'PARSE_SYNTAX' as const,
      severity: 'error' as const,
      message: `${message} at line ${line}`,
      segment: line,
      offset: bytes.at(index),
    };
    if (stops) issues.keep(issue);
    else issues.push(issue);
  };
  /** Reads unquoted text from `i` up to a delimiter, a line break or the end. */
  const unquoted = (from: number): number => {
    let i = from;
    while (i < n && text[i] !== delimiter && breakAt(text, i) === 0) i++;
    return i;
  };

  let i = 0;
  let line = 1;
  while (i < n) {
    const blank = breakAt(text, i);
    if (blank > 0) {
      i += blank;
      line++;
      continue;
    }
    const start = { line, offset: bytes.at(i) };
    const cells: string[] = [];
    for (;;) {
      let value = '';
      if (text[i] === quote) {
        const openLine = line;
        const open = i;
        i++;
        for (;;) {
          const close = text.indexOf(quote, i);
          if (close === -1) {
            line += countLines(text, i, n);
            value += text.slice(i);
            i = n;
            syntax('Unterminated quoted field', openLine, open, true);
            break;
          }
          line += countLines(text, i, close);
          value += text.slice(i, close);
          if (text[close + 1] === quote) {
            value += quote;
            i = close + 2;
            continue;
          }
          i = close + 1;
          if (i < n && text[i] !== delimiter && breakAt(text, i) === 0) {
            // SPEC-Q-158 point 7: text after the closing quote is reported and kept.
            syntax('Unexpected text after a closing quote', line, i);
            const end = unquoted(i);
            value += text.slice(i, end);
            i = end;
          }
          break;
        }
      } else {
        // SPEC-Q-158 point 7: a quote character inside an unquoted field is text.
        const end = unquoted(i);
        value = text.slice(i, end);
        i = end;
      }
      cells.push(value);
      if (i < n && text[i] === delimiter) {
        i++;
        continue;
      }
      const eol = breakAt(text, i);
      if (eol > 0) {
        i += eol;
        line++;
      }
      break;
    }
    yield { cells, line: start.line, offset: start.offset };
  }
}
