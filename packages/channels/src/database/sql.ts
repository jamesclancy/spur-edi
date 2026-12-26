import { SpurError } from '@spur/domain';
import type { DatabaseDialect, DatabaseValue } from './dialect.ts';

// Q-745 point 5: statements in settings use named parameters (`:name`) only, and values are
// always bound, never spliced. This scanner finds the parameters outside string literals,
// quoted identifiers and comments, and leaves PostgreSQL casts (`x::int`) alone.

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
}

type Piece = { kind: 'text'; text: string } | { kind: 'param'; name: string };

const NAME_START = /[A-Za-z_]/;
const NAME_PART = /[A-Za-z0-9_]/;

function tokenize(sql: string): { pieces: Piece[]; semicolon: boolean; unsupported: boolean } {
  const pieces: Piece[] = [];
  let text = '';
  let semicolon = false;
  let unsupported = false;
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
    if (c === "'" || c === '"') {
      // A doubled quote inside is an escaped quote: scanning on finds the real end.
      end = i + 1;
      while (end < sql.length) {
        if (sql.charAt(end) === c) {
          if (sql.charAt(end + 1) === c) end += 2;
          else {
            end++;
            break;
          }
        } else end++;
      }
    } else if (c === '-' && next === '-') end = until('\n', i);
    else if (c === '/' && next === '*') end = until('*/', i + 2);
    else if (c === ':' && next === ':') end = i + 2;
    else if (c === ':' && NAME_START.test(next)) {
      end = i + 2;
      while (end < sql.length && NAME_PART.test(sql.charAt(end))) end++;
      if (text !== '') pieces.push({ kind: 'text', text });
      text = '';
      pieces.push({ kind: 'param', name: sql.slice(i + 1, end) });
      i = end;
      continue;
    } else if (c === ';') semicolon = true;
    text += sql.slice(i, end);
    i = end;
  }
  if (text !== '') pieces.push({ kind: 'text', text });
  return { pieces, semicolon, unsupported };
}

/** Parameters, statement count and first keyword of a settings statement. */
export function scanSql(sql: string): SqlScan {
  const { pieces, semicolon, unsupported } = tokenize(sql);
  const names = pieces.flatMap((p) => (p.kind === 'param' ? [p.name] : []));
  const first = /^\s*([A-Za-z]+)/.exec(sql);
  return { names, semicolon, unsupported, firstWord: first?.[1]?.toLowerCase() ?? '' };
}

/**
 * Replaces each named parameter with the dialect's placeholder and returns the values in
 * order. A name `value` cannot supply fails with CONFIG_INVALID naming the parameter.
 */
export function bindNamed(
  sql: string,
  dialect: Pick<DatabaseDialect, 'placeholder'>,
  value: (name: string) => DatabaseValue | undefined,
): { text: string; params: DatabaseValue[] } {
  const params: DatabaseValue[] = [];
  let text = '';
  for (const piece of tokenize(sql).pieces) {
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
