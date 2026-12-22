// A byte-level JSON reader (RFC 8259) for the JSON codec. It works on the UTF-8 bytes so issues
// carry exact byte offsets (REQ-GRM-004), and it keeps number text as written, never converting
// to a float (REQ-CON-005, REQ-GRM-006).
import type { Issue } from '../../issues/index.ts';
import { MAX_TREE_DEPTH } from '../../tree/schema.ts';
import { IssueLog } from '../issue-log.ts';
import { strictUtf8Decoder as decoder } from './utf8.ts';

interface Located {
  /** 0-based byte offset of the value's first byte in the input. */
  readonly offset: number;
  /** 1-based line of the value's first byte. */
  readonly line: number;
}

export type JsonScalar = Located &
  (
    | { readonly kind: 'string'; readonly value: string }
    | { readonly kind: 'number'; readonly text: string }
    | { readonly kind: 'literal'; readonly text: 'true' | 'false' | 'null' }
  );

export interface JsonArray extends Located {
  readonly kind: 'array';
  readonly items: readonly JsonValue[];
}

export interface JsonObject extends Located {
  readonly kind: 'object';
  /** Members in input order; a repeated name keeps its first position and its last value. */
  readonly members: ReadonlyMap<string, JsonValue>;
}

export type JsonValue = JsonScalar | JsonArray | JsonObject;

export interface ReadResult {
  /** Absent when the input is not valid JSON. */
  readonly value?: JsonValue;
  readonly issues: Issue[];
}

/**
 * Deepest array and object nesting read, counted in tree levels: the root container is level 0,
 * as the root node is in the tree contract. It equals `MAX_TREE_DEPTH` (SPEC-Q-122, decided), and a
 * schemaless tree is never deeper than the JSON it came from, so input the reader accepts never
 * breaks the tree contract's depth limit. The reader recurses once per level, so the limit also
 * keeps the stack bounded.
 */
export const MAX_JSON_DEPTH = MAX_TREE_DEPTH;

/** RFC 8259 number syntax. */
export const JSON_NUMBER = /^-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?$/;

const BOM = [0xef, 0xbb, 0xbf] as const;

/** The number of leading bytes that are a UTF-8 byte order mark (0 or 3). */
export function bomLength(input: Uint8Array): number {
  return input[0] === BOM[0] && input[1] === BOM[1] && input[2] === BOM[2] ? 3 : 0;
}

class SyntaxFailure extends Error {
  readonly reason: string;
  readonly offset: number;
  readonly line: number;
  constructor(reason: string, offset: number, line: number) {
    super(reason);
    this.reason = reason;
    this.offset = offset;
    this.line = line;
  }
}

const ESCAPES: Readonly<Record<number, string>> = {
  34: '"',
  92: '\\',
  47: '/',
  98: '\b',
  102: '\f',
  110: '\n',
  114: '\r',
  116: '\t',
};

class Reader {
  pos: number;
  line = 1;
  readonly log: IssueLog;

  readonly bytes: Uint8Array;

  constructor(bytes: Uint8Array, start: number, log: IssueLog) {
    this.bytes = bytes;
    this.pos = start;
    this.log = log;
  }

  fail(reason: string, offset = this.pos): never {
    throw new SyntaxFailure(reason, offset, this.line);
  }

  skipWhitespace(): void {
    const bytes = this.bytes;
    for (;;) {
      const b = bytes[this.pos];
      if (b === 0x20 || b === 0x09 || b === 0x0d) this.pos++;
      else if (b === 0x0a) {
        this.pos++;
        this.line++;
      } else return;
    }
  }

  value(depth: number): JsonValue {
    this.skipWhitespace();
    const b = this.bytes[this.pos];
    const at = { offset: this.pos, line: this.line };
    switch (b) {
      case 0x7b:
        return this.object(depth + 1, at);
      case 0x5b:
        return this.array(depth + 1, at);
      case 0x22:
        return { kind: 'string', value: this.string(), ...at };
      case 0x74:
        return this.literal('true', at);
      case 0x66:
        return this.literal('false', at);
      case 0x6e:
        return this.literal('null', at);
      case undefined:
        return this.fail('unexpected end of input');
      default:
        if (b === 0x2d || (b >= 0x30 && b <= 0x39)) return this.number(at);
        return this.fail('unexpected character');
    }
  }

  literal(text: 'true' | 'false' | 'null', at: Located): JsonScalar {
    for (let i = 0; i < text.length; i++) {
      if (this.bytes[this.pos + i] !== text.charCodeAt(i)) this.fail('invalid literal', at.offset);
    }
    this.pos += text.length;
    return { kind: 'literal', text, ...at };
  }

  number(at: Located): JsonScalar {
    const bytes = this.bytes;
    let end = this.pos;
    for (;;) {
      const b = bytes[end];
      // Digits, '+', '-', '.', 'e', 'E': the candidate is checked against the grammar below.
      if (
        b !== undefined &&
        ((b >= 0x30 && b <= 0x39) || b === 0x2b || b === 0x2d || b === 0x2e || (b | 0x20) === 0x65)
      ) {
        end++;
      } else break;
    }
    let text = '';
    for (let i = this.pos; i < end; i++) text += String.fromCharCode(bytes[i] as number);
    if (!JSON_NUMBER.test(text)) this.fail('invalid number', at.offset);
    this.pos = end;
    return { kind: 'number', text, ...at };
  }

  string(): string {
    const bytes = this.bytes;
    const start = this.pos;
    this.pos++;
    let out = '';
    let chunk = this.pos;
    for (;;) {
      const b = bytes[this.pos];
      if (b === undefined) this.fail('unterminated string', start);
      if (b === 0x22) {
        out += this.decode(chunk, this.pos);
        this.pos++;
        return out;
      }
      if (b < 0x20) this.fail('control character in string');
      if (b !== 0x5c) {
        this.pos++;
        continue;
      }
      out += this.decode(chunk, this.pos);
      const e = bytes[this.pos + 1];
      if (e === 0x75) {
        let code = 0;
        for (let i = 2; i < 6; i++) {
          const digit = hexValue(bytes[this.pos + i]);
          if (digit < 0) this.fail('invalid \\u escape');
          code = code * 16 + digit;
        }
        // Surrogate halves are kept one by one, so lone ones survive a round trip too.
        out += String.fromCharCode(code);
        this.pos += 6;
      } else {
        const escaped = e === undefined ? undefined : ESCAPES[e];
        if (escaped === undefined) this.fail('invalid escape');
        out += escaped;
        this.pos += 2;
      }
      chunk = this.pos;
    }
  }

  decode(start: number, end: number): string {
    if (start === end) return '';
    try {
      return decoder.decode(this.bytes.subarray(start, end));
    } catch {
      return this.fail('invalid UTF-8', start);
    }
  }

  /** `depth` is the 1-based container count; its tree level is one less. */
  array(depth: number, at: Located): JsonArray {
    if (depth - 1 > MAX_JSON_DEPTH) this.fail('nesting too deep');
    this.pos++;
    const items: JsonValue[] = [];
    this.skipWhitespace();
    if (this.bytes[this.pos] === 0x5d) {
      this.pos++;
      return { kind: 'array', items, ...at };
    }
    for (;;) {
      items.push(this.value(depth));
      this.skipWhitespace();
      const b = this.bytes[this.pos];
      this.pos++;
      if (b === 0x5d) return { kind: 'array', items, ...at };
      if (b !== 0x2c) this.fail("expected ',' or ']'", this.pos - 1);
    }
  }

  object(depth: number, at: Located): JsonObject {
    if (depth - 1 > MAX_JSON_DEPTH) this.fail('nesting too deep');
    this.pos++;
    const members = new Map<string, JsonValue>();
    this.skipWhitespace();
    if (this.bytes[this.pos] === 0x7d) {
      this.pos++;
      return { kind: 'object', members, ...at };
    }
    for (;;) {
      this.skipWhitespace();
      if (this.bytes[this.pos] !== 0x22) this.fail('expected a member name');
      const keyAt = { offset: this.pos, line: this.line };
      const key = this.string();
      this.skipWhitespace();
      if (this.bytes[this.pos] !== 0x3a) this.fail("expected ':'");
      this.pos++;
      const value = this.value(depth);
      if (members.has(key)) {
        // SPEC-Q-122: RFC 8259 leaves repeated names unpredictable; the last value wins, flagged.
        this.log.push({
          code: 'PARSE_SYNTAX',
          severity: 'error',
          message: 'Repeated member name in a JSON object; the last value is kept',
          segment: keyAt.line,
          offset: keyAt.offset,
        });
      }
      members.set(key, value);
      this.skipWhitespace();
      const b = this.bytes[this.pos];
      this.pos++;
      if (b === 0x7d) return { kind: 'object', members, ...at };
      if (b !== 0x2c) this.fail("expected ',' or '}'", this.pos - 1);
    }
  }
}

function hexValue(b: number | undefined): number {
  if (b === undefined) return -1;
  if (b >= 0x30 && b <= 0x39) return b - 0x30;
  const lower = b | 0x20;
  if (lower >= 0x61 && lower <= 0x66) return lower - 0x61 + 10;
  return -1;
}

/**
 * Reads one JSON document: a single root value (section 3), UTF-8 with an optional BOM
 * (REQ-GRM-009). Invalid input yields one `PARSE_SYNTAX` issue with line and byte offset, kept
 * past the issue cap since it stops reading; other issues go through `log` (Q-183).
 */
export function readJson(input: Uint8Array, log = new IssueLog()): ReadResult {
  const reader = new Reader(input, bomLength(input), log);
  try {
    const value = reader.value(0);
    reader.skipWhitespace();
    if (reader.pos < input.length) reader.fail('unexpected content after the JSON value');
    return { value, issues: log.issues };
  } catch (error) {
    if (!(error instanceof SyntaxFailure)) throw error;
    log.keep({
      code: 'PARSE_SYNTAX',
      severity: 'error',
      message: `Invalid JSON at line ${error.line}, byte ${error.offset}: ${error.reason}`,
      segment: error.line,
      offset: error.offset,
    });
    return { issues: log.issues };
  }
}
