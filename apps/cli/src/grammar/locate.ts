// The row (1-based line) of a JSON Pointer in a template's text, for `spur grammar import-x12`
// problems (WP-824, SPEC-Q-1081). One pass over text that JSON.parse has already accepted; it
// descends only into the values on the way to a wanted pointer and skips every other subtree
// without recursion, so the work stays linear in the size of the file.

const WS = new Set([' ', '\t', '\n', '\r']);

/** Escapes one reference token of a JSON Pointer (RFC 6901). */
const escapeToken = (token: string): string => token.replace(/~/g, '~0').replace(/\//g, '~1');

/** `/a/b/c` gives `''`, `/a`, `/a/b` and `/a/b/c`. */
function prefixes(pointer: string): string[] {
  const out = [''];
  let at = pointer.indexOf('/', 1);
  while (at !== -1) {
    out.push(pointer.slice(0, at));
    at = pointer.indexOf('/', at + 1);
  }
  if (pointer !== '') out.push(pointer);
  return out;
}

/**
 * Returns a function from a JSON Pointer to the line where its value starts, or for an object
 * member the line of its key. A pointer that names nothing in the text (a missing property) gets
 * the line of its nearest parent that exists. `pointers` are all the pointers that will be asked.
 */
export function createLocator(
  text: string,
  pointers: readonly string[],
): (pointer: string) => number {
  const newlines: number[] = [];
  for (let i = text.indexOf('\n'); i !== -1; i = text.indexOf('\n', i + 1)) newlines.push(i);
  const lineAt = (pos: number): number => {
    let lo = 0;
    let hi = newlines.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if ((newlines[mid] as number) < pos) lo = mid + 1;
      else hi = mid;
    }
    return lo + 1;
  };

  const wanted = new Set(pointers.flatMap(prefixes));
  const found = new Map<string, number>();
  const ws = (pos: number): number => {
    let at = pos;
    while (at < text.length && WS.has(text[at] as string)) at += 1;
    return at;
  };
  /** The position just after the string starting at `pos`. */
  const stringEnd = (pos: number): number => {
    let at = pos + 1;
    while (at < text.length && text[at] !== '"') at += text[at] === '\\' ? 2 : 1;
    return at + 1;
  };
  /** The position just after the value starting at `pos`, without descending. */
  const skip = (pos: number): number => {
    let at = pos;
    let depth = 0;
    while (at < text.length) {
      const c = text[at];
      if (c === '"') {
        at = stringEnd(at);
        if (depth === 0) return at;
        continue;
      }
      if (c === '{' || c === '[') depth += 1;
      else if (c === '}' || c === ']') {
        if (depth === 0) return at;
        depth -= 1;
        if (depth === 0) return at + 1;
      } else if (depth === 0 && (c === ',' || WS.has(c as string))) return at;
      at += 1;
    }
    return at;
  };

  /** Records the wanted pointers inside the value at `pos` and returns the position after it. */
  const walk = (start: number, pointer: string): number => {
    const pos = ws(start);
    if (!wanted.has(pointer)) return skip(pos);
    if (!found.has(pointer)) found.set(pointer, lineAt(pos));
    const open = text[pos];
    if (open !== '{' && open !== '[') return skip(pos);
    const close = open === '{' ? '}' : ']';
    let at = ws(pos + 1);
    if (text[at] === close) return at + 1;
    for (let index = 0; at < text.length; index += 1) {
      at = ws(at);
      let child: string;
      if (open === '{') {
        const keyEnd = stringEnd(at);
        child = `${pointer}/${escapeToken(JSON.parse(text.slice(at, keyEnd)) as string)}`;
        if (wanted.has(child) && !found.has(child)) found.set(child, lineAt(at));
        at = ws(keyEnd) + 1;
      } else {
        child = `${pointer}/${index}`;
      }
      at = ws(walk(at, child));
      if (text[at] !== ',') return at + 1;
      at += 1;
    }
    return at;
  };
  walk(0, '');

  return (pointer) => {
    const chain = prefixes(pointer);
    for (let i = chain.length - 1; i >= 0; i -= 1) {
      const line = found.get(chain[i] as string);
      if (line !== undefined) return line;
    }
    return 1;
  };
}

/** The line of one pointer in `text`; see createLocator. */
export const lineOf = (text: string, pointer: string): number =>
  createLocator(text, [pointer])(pointer);

const SCALAR = /-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null/y;
const ESCAPE = /\\(?:["\\/bfnrt]|u[0-9A-Fa-f]{4})/y;

/** The position just after the JSON string at `pos`, or minus one minus the position of its fault. */
function jsonStringEnd(text: string, pos: number): number {
  let at = pos + 1;
  while (at < text.length) {
    const code = text.charCodeAt(at);
    if (code === 0x22) return at + 1;
    if (code < 0x20) return -1 - at;
    if (code === 0x5c) {
      ESCAPE.lastIndex = at;
      if (!ESCAPE.test(text)) return -1 - at;
      at = ESCAPE.lastIndex;
    } else at += 1;
  }
  return -1 - at;
}

type Expect = 'value' | 'valueOrClose' | 'key' | 'keyOrClose' | 'colon' | 'commaOrClose' | 'end';
const isKey = (expect: Expect): boolean => expect === 'key' || expect === 'keyOrClose';

/**
 * The position of the first syntax error in `text` as JSON (RFC 8259), or -1 when it has none.
 * Iterative, so a hostile nesting depth cannot overflow the stack. V8's JSON.parse names a
 * position for only some errors.
 */
export function jsonErrorAt(text: string): number {
  const stack: string[] = [];
  const after = (): Expect => (stack.length === 0 ? 'end' : 'commaOrClose');
  let expect: Expect = 'value';
  let pos = 0;
  for (;;) {
    while (pos < text.length && WS.has(text[pos] as string)) pos += 1;
    if (pos >= text.length) return expect === 'end' ? -1 : pos;
    const c = text[pos];
    if (expect === 'end') return pos;
    if (expect === 'colon') {
      if (c !== ':') return pos;
      pos += 1;
      expect = 'value';
    } else if (expect === 'commaOrClose') {
      const top = stack.at(-1);
      if (c === ',') {
        expect = top === '{' ? 'key' : 'value';
        pos += 1;
      } else if (c === (top === '{' ? '}' : ']')) {
        stack.pop();
        pos += 1;
        expect = after();
      } else return pos;
    } else if ((expect === 'keyOrClose' && c === '}') || (expect === 'valueOrClose' && c === ']')) {
      stack.pop();
      pos += 1;
      expect = after();
    } else if (isKey(expect) || c === '"') {
      if (c !== '"') return pos;
      const end = jsonStringEnd(text, pos);
      if (end < 0) return -1 - end;
      pos = end;
      expect = isKey(expect) ? 'colon' : after();
    } else if (c === '{' || c === '[') {
      stack.push(c);
      pos += 1;
      expect = c === '{' ? 'keyOrClose' : 'valueOrClose';
    } else {
      SCALAR.lastIndex = pos;
      if (!SCALAR.test(text)) return pos;
      pos = SCALAR.lastIndex;
      expect = after();
    }
  }
}

/** The 1-based line of position `pos` in `text`. */
export function lineAtPosition(text: string, pos: number): number {
  let line = 1;
  for (let i = text.indexOf('\n'); i !== -1 && i < pos; i = text.indexOf('\n', i + 1)) line += 1;
  return line;
}
