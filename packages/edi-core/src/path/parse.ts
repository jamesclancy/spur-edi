import type { FilterOperator, Path, PathFilter, PathIndex, PathStep } from './ast.ts';
import { readFieldAddress } from './field-address.ts';
import {
  expect,
  readName,
  readPositiveInt,
  type Scanner,
  scanner,
  syntaxError,
} from './scanner.ts';

const INDEX = /(?:[0-9]+|last)\]/y;

/**
 * Parses a path (section 9):
 *
 * ```text
 * path    := step ('/' step)*
 * step    := NAME filter* index?
 * filter  := '[' fieldAddr ('=' | '!=') literal ']'
 * index   := '[' (INT | 'last') ']'
 * ```
 *
 * SPEC-Q-079: a literal is either quoted (`'...'` or `"..."`, no escapes) or bare: one or more
 * characters up to the closing `]`, not starting with a quote or `=`.
 *
 * Throws `SpurError` `MAPPING_ERROR` naming the column of the first error (Q-029). Prefer
 * `compilePath`, which caches.
 */
export function parsePath(text: string): Path {
  const s = scanner('path', text);
  const steps: PathStep[] = [readStep(s)];
  while (s.pos < text.length) {
    expect(s, '/');
    steps.push(readStep(s));
  }
  return Object.freeze({ steps: Object.freeze(steps) });
}

function readStep(s: Scanner): PathStep {
  const name = readName(s, 'a record or group name');
  const filters: PathFilter[] = [];
  let index: PathIndex | undefined;
  while (s.text[s.pos] === '[') {
    if (index !== undefined) throw syntaxError(s, 'an index must be the last bracket of a step');
    s.pos += 1;
    INDEX.lastIndex = s.pos;
    if (INDEX.test(s.text)) {
      index = s.text.startsWith('last', s.pos) ? 'last' : readPositiveInt(s, 'an index');
      s.pos = INDEX.lastIndex;
    } else {
      filters.push(readFilter(s));
    }
  }
  return Object.freeze({
    name,
    filters: Object.freeze(filters),
    ...(index === undefined ? {} : { index }),
  });
}

function readFilter(s: Scanner): PathFilter {
  const address = readFieldAddress(s);
  const op = readOperator(s);
  const value = readLiteral(s);
  expect(s, ']');
  return Object.freeze({ address, op, value });
}

function readOperator(s: Scanner): FilterOperator {
  const op = s.text.startsWith('!=', s.pos) ? '!=' : s.text[s.pos] === '=' ? '=' : undefined;
  if (op === undefined) throw syntaxError(s, "expected '=' or '!='");
  s.pos += op.length;
  return op;
}

function readLiteral(s: Scanner): string {
  const first = s.text[s.pos];
  if (first === "'" || first === '"') {
    const end = s.text.indexOf(first, s.pos + 1);
    if (end < 0) throw syntaxError(s, 'unclosed quoted literal');
    const value = s.text.slice(s.pos + 1, end);
    s.pos = end + 1;
    return value;
  }
  if (first === '=') throw syntaxError(s, "a literal starting with '=' must be quoted");
  const close = s.text.indexOf(']', s.pos);
  const end = close < 0 ? s.text.length : close;
  if (end === s.pos) throw syntaxError(s, 'expected a literal');
  const value = s.text.slice(s.pos, end);
  s.pos = end;
  return value;
}
