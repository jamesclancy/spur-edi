import { SpurError } from '@spur/domain';

/** What a scanner reads; names the error message ("Invalid path ..."). */
export type SyntaxKind = 'path' | 'field address';

/** Cursor over a path or field-address text. `pos` is 0-based; messages use 1-based columns. */
export interface Scanner {
  readonly kind: SyntaxKind;
  readonly text: string;
  pos: number;
}

export function scanner(kind: SyntaxKind, text: string): Scanner {
  return { kind, text, pos: 0 };
}

/**
 * Invalid paths and field addresses are part of the mapping's code (Q-029): `MAPPING_ERROR`. The
 * message names the column only, never the text, which may embed document values.
 */
export function syntaxError(s: Scanner, reason: string): SpurError {
  const column = s.pos + 1;
  return new SpurError('MAPPING_ERROR', `Invalid ${s.kind} at column ${column}: ${reason}`, {
    details: { kind: s.kind, column, reason },
  });
}

// SPEC-Q-079: record, group and field ids are letters, digits, '_', '-', ':' (XML prefix) and '@' (XML attribute).
const NAME = /[A-Za-z0-9_:@-]+/y;
const DIGITS = /[0-9]+/y;

/**
 * SPEC-Q-079: names that would reach `Object.prototype` when used as a key of `Node.f` or of a
 * composite. Writes to them are lost or replace a prototype, so they are rejected outright.
 */
export const RESERVED_NAMES: ReadonlySet<string> = new Set(['__proto__']);

export function readName(s: Scanner, what: string): string {
  NAME.lastIndex = s.pos;
  const match = NAME.exec(s.text);
  if (match === null) throw syntaxError(s, `expected ${what}`);
  if (RESERVED_NAMES.has(match[0])) throw syntaxError(s, `'${match[0]}' is a reserved name`);
  s.pos = NAME.lastIndex;
  return match[0];
}

/** A positive decimal integer without leading zeros. */
export function readPositiveInt(s: Scanner, what: string): number {
  DIGITS.lastIndex = s.pos;
  const match = DIGITS.exec(s.text);
  if (match === null || match[0].startsWith('0')) {
    throw syntaxError(s, `expected ${what} (a positive integer)`);
  }
  const value = Number(match[0]);
  if (!Number.isSafeInteger(value)) throw syntaxError(s, `${what} is too large`);
  s.pos = DIGITS.lastIndex;
  return value;
}

export function expect(s: Scanner, char: string): void {
  if (s.text[s.pos] !== char) throw syntaxError(s, `expected '${char}'`);
  s.pos += 1;
}
