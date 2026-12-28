// The `template` editype's template language (Q-744 point 2, WP-706), parsed here so that grammar
// validation and the edi-core renderer read templates the same way. Logic-less: `{{path}}` inserts
// the first value at a path, `{{#each path}}...{{/each}}` repeats for each node,
// `{{#if path}}...{{/if}}` renders when the path has a value, and `{{{{` writes a literal `{{`.
// No code runs. Templates come from grammars, so parsing is iterative, linear in the text's length
// and bounded by the limits below; errors name the line and column, never the template text.

/**
 * Most UTF-8 bytes a template text may have (Q-790 point 3); the schema caps its characters.
 * Q-944: the encoded length is measured in UTF-8, the encoding grammars are stored in.
 */
export const TEMPLATE_MAX_BYTES = 65_536;
/** Deepest nesting of `each` and `if` blocks. */
export const TEMPLATE_MAX_DEPTH = 64;

/** A field address (section 9): `1004`, `C002.1001`, `C516[2].5025`, `1004[2]`. */
export interface TemplateFieldAddress {
  readonly field: string;
  readonly repeat?: number;
  readonly sub?: string;
}

/** A path filter `[fieldAddr = literal]` or `[fieldAddr != literal]` (section 9). */
export interface TemplatePathFilter {
  readonly address: TemplateFieldAddress;
  readonly op: '=' | '!=';
  readonly value: string;
}

/** A path step `NAME filter* index?` (section 9). */
export interface TemplatePathStep {
  readonly name: string;
  readonly filters: readonly TemplatePathFilter[];
  readonly index?: number | 'last';
}

/** A node path relative to the current node; the same shape as edi-core's `Path`. */
export interface TemplateNodePath {
  readonly steps: readonly TemplatePathStep[];
}

/** Where a tag starts in the template text, both 1-based. */
export interface TemplatePosition {
  readonly line: number;
  readonly column: number;
}

/** A value: the nodes at `path` (none: the current node), then the field `field` of the first. */
export interface TemplateValue {
  readonly path: TemplateNodePath;
  readonly field: TemplateFieldAddress;
}

export type TemplatePart =
  | { readonly kind: 'text'; readonly text: string }
  | ({ readonly kind: 'value' } & TemplateValue & TemplatePosition)
  | ({ readonly kind: 'if'; readonly body: readonly TemplatePart[] } & TemplateValue &
      TemplatePosition)
  | ({
      readonly kind: 'each';
      readonly path: TemplateNodePath;
      readonly body: readonly TemplatePart[];
    } & TemplatePosition);

/** A parsed template: its parts in order. */
export interface ParsedTemplate {
  readonly parts: readonly TemplatePart[];
}

/** Why a template does not parse, at a 1-based line and column. */
export interface TemplateSyntaxError extends TemplatePosition {
  readonly reason: string;
}

export type TemplateParseResult =
  | { readonly ok: true; readonly template: ParsedTemplate }
  | { readonly ok: false; readonly error: TemplateSyntaxError };

/** UTF-8 length of `text`, counted without allocating; a lone surrogate counts as U+FFFD. */
export function utf8Length(text: string): number {
  let bytes = 0;
  for (let i = 0; i < text.length; i++) {
    const unit = text.charCodeAt(i);
    if (unit < 0x80) bytes += 1;
    else if (unit < 0x800) bytes += 2;
    else if (unit >= 0xd800 && unit <= 0xdbff && isLow(text.charCodeAt(i + 1))) {
      bytes += 4;
      i++;
    } else bytes += 3;
  }
  return bytes;
}

const isLow = (unit: number): boolean => unit >= 0xdc00 && unit <= 0xdfff;

/** Thrown inside the parser with an offset into the template; turned into a result at the top. */
class Fault {
  readonly offset: number;
  readonly reason: string;
  constructor(offset: number, reason: string) {
    this.offset = offset;
    this.reason = reason;
  }
}

// Section 9 path syntax, as in edi-core's path parser (SPEC-Q-079 names and literals).
const NAME = /[A-Za-z0-9_:@-]+/y;
const DIGITS = /[0-9]+/y;
const INDEX = /(?:[0-9]+|last)\]/y;
const RESERVED = new Set(['__proto__']);

/** A cursor over one tag's content; `base` is the content's offset in the template. */
class Cursor {
  pos = 0;
  readonly text: string;
  readonly base: number;
  constructor(text: string, base: number) {
    this.text = text;
    this.base = base;
  }

  fail(reason: string): never {
    throw new Fault(this.base + this.pos, reason);
  }

  match(re: RegExp): string | undefined {
    re.lastIndex = this.pos;
    const m = re.exec(this.text);
    if (m === null) return undefined;
    this.pos = re.lastIndex;
    return m[0];
  }

  name(what: string): string {
    const start = this.pos;
    const name = this.match(NAME) ?? this.fail(`expected ${what}`);
    if (RESERVED.has(name)) {
      this.pos = start;
      this.fail(`'${name}' is a reserved name`);
    }
    return name;
  }

  positiveInt(what: string): number {
    const digits = this.match(DIGITS);
    if (digits === undefined || digits.startsWith('0')) {
      this.fail(`expected ${what} (a positive integer)`);
    }
    const value = Number(digits);
    if (!Number.isSafeInteger(value)) this.fail(`${what} is too large`);
    return value;
  }

  expect(char: string): void {
    if (this.text[this.pos] !== char) this.fail(`expected '${char}'`);
    this.pos += 1;
  }
}

function fieldAddress(c: Cursor): TemplateFieldAddress {
  const field = c.name('a field id');
  let repeat: number | undefined;
  if (c.text[c.pos] === '[') {
    c.pos += 1;
    repeat = c.positiveInt('a repeat number');
    c.expect(']');
  }
  let sub: string | undefined;
  if (c.text[c.pos] === '.') {
    c.pos += 1;
    sub = c.name('a sub-field id');
  }
  return {
    field,
    ...(repeat === undefined ? {} : { repeat }),
    ...(sub === undefined ? {} : { sub }),
  };
}

function literal(c: Cursor): string {
  const first = c.text[c.pos];
  if (first === "'" || first === '"') {
    const end = c.text.indexOf(first, c.pos + 1);
    if (end < 0) c.fail('unclosed quoted literal');
    const value = c.text.slice(c.pos + 1, end);
    c.pos = end + 1;
    return value;
  }
  if (first === '=') c.fail("a literal starting with '=' must be quoted");
  const close = c.text.indexOf(']', c.pos);
  const end = close < 0 ? c.text.length : close;
  if (end === c.pos) c.fail('expected a literal');
  const value = c.text.slice(c.pos, end);
  c.pos = end;
  return value;
}

function step(c: Cursor): TemplatePathStep {
  const name = c.name('a record or group name');
  const filters: TemplatePathFilter[] = [];
  let index: number | 'last' | undefined;
  while (c.text[c.pos] === '[') {
    if (index !== undefined) c.fail('an index must be the last bracket of a step');
    c.pos += 1;
    INDEX.lastIndex = c.pos;
    if (INDEX.test(c.text)) {
      index = c.text.startsWith('last', c.pos) ? 'last' : c.positiveInt('an index');
      c.pos = INDEX.lastIndex;
      continue;
    }
    const address = fieldAddress(c);
    const op = c.text.startsWith('!=', c.pos) ? '!=' : c.text[c.pos] === '=' ? '=' : undefined;
    if (op === undefined) c.fail("expected '=' or '!='");
    c.pos += op.length;
    const value = literal(c);
    c.expect(']');
    filters.push({ address, op, value });
  }
  return { name, filters, ...(index === undefined ? {} : { index }) };
}

/** `step ('/' step)*`, the whole content. */
function nodePath(c: Cursor): TemplateNodePath {
  const steps = [step(c)];
  while (c.pos < c.text.length) {
    c.expect('/');
    steps.push(step(c));
  }
  return { steps };
}

/**
 * `(step '/')* fieldAddr`, the whole content: steps from the current node, then a field.
 * Q-944: a value path is node steps followed by a field address.
 */
function value(c: Cursor): TemplateValue {
  const steps: TemplatePathStep[] = [];
  for (;;) {
    const start = c.pos;
    const s = step(c);
    if (c.text[c.pos] === '/') {
      c.pos += 1;
      steps.push(s);
      continue;
    }
    // The last segment is a field address, not a step: read it again as one.
    c.pos = start;
    const field = fieldAddress(c);
    if (c.pos !== c.text.length) c.fail('unexpected character');
    return { path: { steps }, field };
  }
}

interface Open {
  readonly kind: 'each' | 'if';
  readonly offset: number;
  readonly body: TemplatePart[];
  readonly make: (body: readonly TemplatePart[]) => TemplatePart;
}

function position(text: string, offset: number): TemplatePosition {
  let line = 1;
  let lineStart = 0;
  for (let i = text.indexOf('\n'); i >= 0 && i < offset; i = text.indexOf('\n', i + 1)) {
    line += 1;
    lineStart = i + 1;
  }
  return { line, column: offset - lineStart + 1 };
}

/** Positions of increasing offsets in one pass, so a template with many tags stays linear. */
class Lines {
  #offset = 0;
  #line = 1;
  #lineStart = 0;
  readonly text: string;
  constructor(text: string) {
    this.text = text;
  }

  at(offset: number): TemplatePosition {
    for (let i = this.text.indexOf('\n', this.#offset); i >= 0 && i < offset; ) {
      this.#line += 1;
      this.#lineStart = i + 1;
      i = this.text.indexOf('\n', i + 1);
    }
    this.#offset = offset;
    return { line: this.#line, column: offset - this.#lineStart + 1 };
  }
}

function parse(text: string): ParsedTemplate {
  const lines = new Lines(text);
  const root: TemplatePart[] = [];
  const stack: Open[] = [];
  const body = (): TemplatePart[] => stack.at(-1)?.body ?? root;
  // Text runs between tags are joined once, flat, rather than concatenated piece by piece.
  let pending: string[] = [];
  const pushText = (t: string): void => {
    if (t !== '') pending.push(t);
  };
  const flush = (): void => {
    if (pending.length > 0) body().push({ kind: 'text', text: pending.join('') });
    pending = [];
  };
  let pos = 0;
  for (let open = text.indexOf('{{', pos); open >= 0; open = text.indexOf('{{', pos)) {
    pushText(text.slice(pos, open));
    if (text.startsWith('{{{{', open)) {
      pushText('{{');
      pos = open + 4;
      continue;
    }
    // Q-944: a tag ends at the first `}}`; no white space trimming, no standalone lines.
    const close = text.indexOf('}}', open + 2);
    if (close < 0) throw new Fault(open, "unclosed tag: no '}}' follows '{{'");
    pos = close + 2;
    const content = text.slice(open + 2, close);
    flush();
    const at = lines.at(open);
    const blockOf = (prefix: string): Cursor =>
      new Cursor(content.slice(prefix.length), open + 2 + prefix.length);
    if (content.startsWith('#each ')) {
      if (stack.length >= TEMPLATE_MAX_DEPTH) {
        throw new Fault(open, `blocks nest deeper than ${TEMPLATE_MAX_DEPTH} levels`);
      }
      const path = nodePath(blockOf('#each '));
      stack.push({
        kind: 'each',
        offset: open,
        body: [],
        make: (b) => ({ kind: 'each', path, body: b, ...at }),
      });
    } else if (content.startsWith('#if ')) {
      if (stack.length >= TEMPLATE_MAX_DEPTH) {
        throw new Fault(open, `blocks nest deeper than ${TEMPLATE_MAX_DEPTH} levels`);
      }
      const v = value(blockOf('#if '));
      stack.push({
        kind: 'if',
        offset: open,
        body: [],
        make: (b) => ({ kind: 'if', ...v, body: b, ...at }),
      });
    } else if (content === '/each' || content === '/if') {
      const top = stack.pop();
      const kind = content.slice(1);
      if (top === undefined) throw new Fault(open, `{{/${kind}}} closes no open block`);
      if (top.kind !== kind) {
        const from = position(text, top.offset);
        throw new Fault(
          open,
          `{{/${kind}}} does not close the {{#${top.kind}}} at line ${from.line}, column ${from.column}`,
        );
      }
      body().push(top.make(top.body));
    } else if (content.startsWith('#') || content.startsWith('/')) {
      throw new Fault(open, 'unknown block: only #each, #if, /each and /if are blocks');
    } else if (content === '') {
      throw new Fault(open, 'empty tag');
    } else {
      body().push({ kind: 'value', ...value(new Cursor(content, open + 2)), ...at });
    }
  }
  pushText(text.slice(pos));
  flush();
  const unclosed = stack.at(-1);
  if (unclosed !== undefined) {
    throw new Fault(
      unclosed.offset,
      `unclosed {{#${unclosed.kind}}}: no {{/${unclosed.kind}}} follows`,
    );
  }
  return { parts: root };
}

/**
 * Parses a template text (Q-744 point 2). A fault comes back as `{ ok: false }` with its 1-based
 * line and column and a reason that never quotes the text.
 */
export function parseTemplate(text: string): TemplateParseResult {
  if (utf8Length(text) > TEMPLATE_MAX_BYTES) {
    return {
      ok: false,
      error: {
        line: 1,
        column: 1,
        reason: `the template is longer than ${TEMPLATE_MAX_BYTES} UTF-8 bytes`,
      },
    };
  }
  try {
    return { ok: true, template: parse(text) };
  } catch (error) {
    if (!(error instanceof Fault)) throw error;
    return { ok: false, error: { ...position(text, error.offset), reason: error.reason } };
  }
}
