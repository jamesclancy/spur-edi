import { SpurError } from '@spur/domain';
import type { DatabaseDialect, DatabaseDialectName, DatabaseValue } from './dialect.ts';

// Q-745 point 5: statements in settings use named parameters (`:name`) only, and values are
// always bound, never spliced. This scanner finds the parameters outside string literals,
// quoted identifiers and comments, and leaves PostgreSQL casts (`x::int`) alone. Quoting
// follows the dialect (WP-708): MySQL adds `backtick` identifiers and `#` comments, and
// SQL Server [bracket] identifiers.

export interface SqlScan {
  /** Parameter names in order of appearance, repeats included. */
  names: string[];
  /** True when a `;` appears outside literals and comments: more than one statement. */
  semicolon: boolean;
  /** The first keyword, lower case (`select`, `update`), or '' when there is none. */
  firstWord: string;
  /**
   * True when the statement uses quoting this scanner does not model: `E'…'` escape strings
   * (backslash escapes) or `$…$` (dollar quotes, positional parameters). Such statements are
   * refused, so a quote the scanner misreads can never hide a `;`.
   */
  unsupported: boolean;
  /** True when every `(` outside literals and comments is closed, never before it opens. */
  balanced: boolean;
  /** Bare words outside parentheses, literals and comments, lower case, in order. */
  topWords: string[];
}

type Piece = { kind: 'text'; text: string } | { kind: 'param'; name: string };

const NAME_START = /[A-Za-z_]/;
const NAME_PART = /[A-Za-z0-9_]/;

/** A T-SQL numeric literal: decimal with an optional unsigned exponent, or hexadecimal. */
const MSSQL_NUMBER = /^(?:\d+\.?\d*|\.\d+)(?:[eE]\d+)?$|^0[xX][0-9A-Fa-f]*$/;

/**
 * The end of a block comment opened at `from`. PostgreSQL and SQL Server nest block comments
 * (`/* /* *\/ still a comment *\/`), so the comment ends at the `*\/` that closes the first `/*`.
 */
function nestedCommentEnd(sql: string, from: number): number {
  let depth = 0;
  let i = from;
  while (i < sql.length) {
    if (sql.startsWith('/*', i)) {
      depth++;
      i += 2;
    } else if (sql.startsWith('*/', i)) {
      depth--;
      i += 2;
      if (depth === 0) return i;
    } else i++;
  }
  return sql.length;
}

interface Tokens {
  pieces: Piece[];
  semicolon: boolean;
  unsupported: boolean;
  balanced: boolean;
  topWords: string[];
}

/** Closing character of each quote that opens a literal or a quoted identifier. */
const QUOTES: Record<DatabaseDialectName, Record<string, string>> = {
  postgres: { "'": "'", '"': '"' },
  mysql: { "'": "'", '"': '"', '`': '`' },
  mssql: { "'": "'", '"': '"', '[': ']' },
};

function tokenize(sql: string, dialect: DatabaseDialectName = 'postgres'): Tokens {
  const pieces: Piece[] = [];
  const topWords: string[] = [];
  const quotes = QUOTES[dialect];
  let text = '';
  let semicolon = false;
  let unsupported = false;
  let depth = 0;
  let balanced = true;
  let i = 0;
  const until = (end: string, from: number): number => {
    const at = sql.indexOf(end, from);
    return at === -1 ? sql.length : at + end.length;
  };
  while (i < sql.length) {
    const c = sql.charAt(i);
    const next = sql.charAt(i + 1);
    let end = i + 1;
    const prev = sql.charAt(i - 1);
    // `E'…'` (any case) after a non-identifier character, and `$` that does not end an
    // identifier (`price$`): escape strings, dollar quotes and `$1` are not modelled.
    if (c === "'" && /[Ee]/.test(prev) && !NAME_PART.test(sql.charAt(i - 2))) unsupported = true;
    if (c === '$' && !NAME_PART.test(prev)) unsupported = true;
    // MySQL runs `/*! … */` as code, and `--` starts a comment only before a space.
    if (dialect === 'mysql' && c === '/' && next === '*' && sql.charAt(i + 2) === '!') {
      unsupported = true;
    }
    if (dialect === 'mysql' && c === '-' && next === '-' && !/\s/.test(sql.charAt(i + 2))) {
      unsupported = true;
    }
    const close = Object.hasOwn(quotes, c) ? quotes[c] : undefined;
    if (close !== undefined) {
      // A doubled closing quote inside is an escaped one: scanning on finds the real end.
      end = i + 1;
      while (end < sql.length) {
        if (sql.charAt(end) === close) {
          if (sql.charAt(end + 1) === close) end += 2;
          else {
            end++;
            break;
          }
        } else end++;
      }
    } else if ((c === '-' && next === '-') || (c === '#' && dialect === 'mysql')) {
      // A line comment ends at a carriage return as well as at a line feed.
      end = Math.min(until('\n', i), until('\r', i));
    } else if (c === '/' && next === '*') {
      end = dialect === 'mysql' ? until('*/', i + 2) : nestedCommentEnd(sql, i);
    } else if (c === ':' && next === ':') end = i + 2;
    else if (c === ':' && NAME_START.test(next)) {
      end = i + 2;
      while (end < sql.length && NAME_PART.test(sql.charAt(end))) end++;
      if (text !== '') pieces.push({ kind: 'text', text });
      text = '';
      pieces.push({ kind: 'param', name: sql.slice(i + 1, end) });
      i = end;
      continue;
    } else if (c === ';') semicolon = true;
    else if (c === '(') depth++;
    else if (c === ')') {
      depth--;
      if (depth < 0) balanced = false;
    } else if (
      dialect === 'mssql' &&
      (/\d/.test(c) || (c === '.' && /\d/.test(next))) &&
      !NAME_PART.test(prev) &&
      prev !== '.'
    ) {
      // A T-SQL number ends where its digits do, so `0x0waitfor` or `1e1waitfor` is a number
      // followed by a keyword. A letter glued to a number is refused rather than modelled.
      while (end < sql.length && /[0-9A-Za-z_.]/.test(sql.charAt(end))) end++;
      if (!MSSQL_NUMBER.test(sql.slice(i, end))) unsupported = true;
    } else if (NAME_START.test(c) && !NAME_START.test(prev)) {
      // A word may follow digits directly: T-SQL reads `1DELETE` as `1 DELETE`.
      while (end < sql.length && NAME_PART.test(sql.charAt(end))) end++;
      if (depth === 0) topWords.push(sql.slice(i, end).toLowerCase());
    }
    text += sql.slice(i, end);
    i = end;
  }
  if (text !== '') pieces.push({ kind: 'text', text });
  return { pieces, semicolon, unsupported, balanced: balanced && depth === 0, topWords };
}

/** Parameters, statement count and first keyword of a settings statement. */
export function scanSql(sql: string, dialect: DatabaseDialectName = 'postgres'): SqlScan {
  const { pieces, ...rest } = tokenize(sql, dialect);
  const names = pieces.flatMap((p) => (p.kind === 'param' ? [p.name] : []));
  const first = /^\s*([A-Za-z]+)/.exec(sql);
  return { names, ...rest, firstWord: first?.[1]?.toLowerCase() ?? '' };
}

/**
 * Replaces each named parameter with the dialect's placeholder and returns the values in
 * order. A name `value` cannot supply fails with CONFIG_INVALID naming the parameter.
 */
export function bindNamed(
  sql: string,
  dialect: Pick<DatabaseDialect, 'placeholder'> & { name?: DatabaseDialectName },
  value: (name: string) => DatabaseValue | undefined,
): { text: string; params: DatabaseValue[] } {
  const params: DatabaseValue[] = [];
  let text = '';
  for (const piece of tokenize(sql, dialect.name).pieces) {
    if (piece.kind === 'text') {
      text += piece.text;
      continue;
    }
    const bound = value(piece.name);
    if (bound === undefined) {
      throw new SpurError('CONFIG_INVALID', 'A statement parameter has no value', {
        details: { parameter: piece.name },
      });
    }
    params.push(bound);
    text += dialect.placeholder(params.length);
  }
  return { text, params };
}
