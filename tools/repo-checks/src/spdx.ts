/**
 * Minimal SPDX license expression evaluator for the section 17 license gate.
 *
 * Grammar (SPDX annex D, simplified): `or := and ("OR" and)*`,
 * `and := atom ("AND" atom)*`, `atom := "(" or ")" | id ["WITH" id]`.
 * AND binds tighter than OR. An expression passes when it can be satisfied
 * using allowed licenses only: OR needs one allowed branch, AND needs every
 * part allowed. `WITH` exceptions, `+` suffixes, unknown ids and parse errors
 * all fail; a reviewed case goes in license-exceptions.json instead.
 */

export const ALLOWED_LICENSES = [
  'MIT',
  'MIT-0',
  'Apache-2.0',
  'BSD-2-Clause',
  'BSD-3-Clause',
  'ISC',
  '0BSD',
  'CC0-1.0',
  'Unlicense',
  'MPL-2.0',
  // Q-710: a permissive licence, allowed by the spec owner (aws-cdk-lib bundles such code).
  'BlueOak-1.0.0',
] as const;

const allowedLower = new Set<string>(ALLOWED_LICENSES.map((l) => l.toLowerCase()));

type Token = { kind: 'open' | 'close' | 'and' | 'or' | 'with' } | { kind: 'id'; value: string };

function tokenize(expression: string): Token[] | undefined {
  const tokens: Token[] = [];
  const pattern = /\s*(\(|\)|[^\s()]+)/y;
  let position = 0;
  for (let match = pattern.exec(expression); match !== null; match = pattern.exec(expression)) {
    position = pattern.lastIndex;
    const word = match[1] ?? '';
    const upper = word.toUpperCase();
    if (word === '(') tokens.push({ kind: 'open' });
    else if (word === ')') tokens.push({ kind: 'close' });
    else if (upper === 'AND') tokens.push({ kind: 'and' });
    else if (upper === 'OR') tokens.push({ kind: 'or' });
    else if (upper === 'WITH') tokens.push({ kind: 'with' });
    else tokens.push({ kind: 'id', value: word });
  }
  return expression.slice(position).trim() === '' ? tokens : undefined;
}

class Parser {
  private index = 0;
  private readonly tokens: Token[];

  constructor(tokens: Token[]) {
    this.tokens = tokens;
  }

  parse(): boolean | undefined {
    const value = this.or();
    if (value === undefined || this.index !== this.tokens.length) return undefined;
    return value;
  }

  private peek(): Token | undefined {
    return this.tokens[this.index];
  }

  private or(): boolean | undefined {
    let value = this.and();
    while (value !== undefined && this.peek()?.kind === 'or') {
      this.index += 1;
      const right = this.and();
      if (right === undefined) return undefined;
      value = value || right;
    }
    return value;
  }

  private and(): boolean | undefined {
    let value = this.atom();
    while (value !== undefined && this.peek()?.kind === 'and') {
      this.index += 1;
      const right = this.atom();
      if (right === undefined) return undefined;
      value = value && right;
    }
    return value;
  }

  private atom(): boolean | undefined {
    const token = this.peek();
    if (token === undefined) return undefined;
    this.index += 1;
    if (token.kind === 'open') {
      const inner = this.or();
      if (inner === undefined || this.peek()?.kind !== 'close') return undefined;
      this.index += 1;
      return inner;
    }
    if (token.kind !== 'id') return undefined;
    if (this.peek()?.kind === 'with') {
      this.index += 1;
      const exception = this.peek();
      if (exception?.kind !== 'id') return undefined;
      this.index += 1;
      return false;
    }
    return allowedLower.has(token.value.toLowerCase());
  }
}

/** True when the SPDX expression is satisfiable with allowlisted licenses only. */
export function isLicenseAllowed(expression: string): boolean {
  const tokens = tokenize(expression);
  if (tokens === undefined || tokens.length === 0) return false;
  return new Parser(tokens).parse() ?? false;
}
