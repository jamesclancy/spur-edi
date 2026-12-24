// The semantic compare of XML files without a grammar (specs/holdout-format.md "Compare rules",
// `xml` row): attribute order, insignificant whitespace between elements and namespace prefixes
// are ignored; namespace URIs are compared. A small namespace-aware reader, written for this
// package: elements, attributes, text, CDATA, comments, processing instructions and the
// predefined and numeric character references. A DOCTYPE with an internal subset is refused.
import type { IgnoreRule } from './ignore.ts';
import { picks } from './ignore.ts';

/** One element: namespace URI, local name, attributes by `{uri}local`, and its children. */
export interface XElem {
  uri: string;
  local: string;
  attrs: Map<string, string>;
  children: XChild[];
}
export type XChild = XElem | string;

const XML_URI = 'http://www.w3.org/XML/1998/namespace';
const XMLNS_URI = 'http://www.w3.org/2000/xmlns/';
/** Deeper documents are refused; holdout files are shallow. */
export const MAX_XML_DEPTH = 256;

class NotWellFormed extends Error {}
const fail = (): never => {
  throw new NotWellFormed('not well-formed');
};

const NAME = /^[A-Za-z_][\w.-]*(?::[A-Za-z_][\w.-]*)?/;
const ENTITIES: Record<string, string> = { lt: '<', gt: '>', amp: '&', apos: "'", quot: '"' };

function decode(bytes: Uint8Array): string {
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder('utf-16be').decode(bytes);
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder('utf-16le').decode(bytes);
  const head = Buffer.from(bytes.subarray(0, 200)).toString('latin1');
  const declared =
    /^(?:\uFEFF|\xEF\xBB\xBF)?<\?xml[^>]*encoding\s*=\s*["']([A-Za-z0-9._-]+)["']/.exec(head)?.[1];
  const label = declared ?? 'utf-8';
  const text = new TextDecoder(label, { fatal: true }).decode(bytes);
  return text.replace(/^\uFEFF/, '');
}

function expandRefs(text: string): string {
  return text.replace(/&([^;&\s]*);|&/g, (_whole, ref: string | undefined) => {
    if (ref === undefined) return fail();
    if (ref.startsWith('#x')) return codePoint(Number.parseInt(ref.slice(2), 16), ref.slice(2));
    if (ref.startsWith('#')) return codePoint(Number.parseInt(ref.slice(1), 10), ref.slice(1));
    return ENTITIES[ref] ?? fail();
  });
}

function codePoint(n: number, digits: string): string {
  if (digits === '' || !Number.isFinite(n) || n <= 0 || n > 0x10ffff) return fail();
  return String.fromCodePoint(n);
}

interface Open {
  qname: string;
  elem: XElem;
  scope: Map<string, string>;
  text: string[];
}

/** Parses an XML document; undefined when it is not well-formed. */
export function parseXml(bytes: Uint8Array): XElem | undefined {
  try {
    return read(decode(bytes).replace(/\r\n?/g, '\n'));
  } catch {
    return undefined;
  }
}

function read(src: string): XElem {
  let i = 0;
  let root: XElem | undefined;
  const stack: Open[] = [];
  const top = (): Open | undefined => stack[stack.length - 1];
  const skipTo = (end: string): string => {
    const at = src.indexOf(end, i);
    if (at === -1) fail();
    const body = src.slice(i, at);
    i = at + end.length;
    return body;
  };
  while (i < src.length) {
    const open = top();
    if (src.startsWith('<!--', i)) {
      i += 4;
      if (skipTo('-->').includes('--')) fail();
    } else if (src.startsWith('<?', i)) {
      i += 2;
      skipTo('?>');
    } else if (src.startsWith('<![CDATA[', i)) {
      if (open === undefined) fail();
      i += 9;
      open?.text.push(skipTo(']]>'));
      // Marked so whitespace-only CDATA is still content.
      open?.text.push('\u0000');
    } else if (src.startsWith('<!DOCTYPE', i)) {
      if (root !== undefined || open !== undefined) fail();
      i += 9;
      const body = skipTo('>');
      if (body.includes('[')) fail();
    } else if (src.startsWith('</', i)) {
      i += 2;
      const name = NAME.exec(src.slice(i))?.[0] ?? fail();
      i += name.length;
      while (src[i] === ' ' || src[i] === '\t' || src[i] === '\n') i++;
      if (src[i] !== '>') fail();
      i++;
      if (open === undefined || open.qname !== name) fail();
      close(stack);
    } else if (src[i] === '<') {
      i++;
      const qname = NAME.exec(src.slice(i))?.[0] ?? fail();
      i += qname.length;
      const raw: [string, string][] = [];
      for (;;) {
        const ws = /^[ \t\n]*/.exec(src.slice(i))?.[0] ?? '';
        i += ws.length;
        if (src.startsWith('/>', i) || src[i] === '>') break;
        if (ws === '') fail();
        const name = NAME.exec(src.slice(i))?.[0] ?? fail();
        i += name.length;
        const eq = /^[ \t\n]*=[ \t\n]*/.exec(src.slice(i))?.[0] ?? fail();
        i += eq.length;
        const quote = src[i];
        if (quote !== '"' && quote !== "'") fail();
        i++;
        const value = skipTo(quote as string);
        if (value.includes('<')) fail();
        raw.push([name, expandRefs(value.replace(/[\t\n]/g, ' '))]);
      }
      const selfClosing = src.startsWith('/>', i);
      i += selfClosing ? 2 : 1;
      if (open === undefined && root !== undefined) fail();
      if (stack.length >= MAX_XML_DEPTH) fail();
      const scope = new Map(open?.scope ?? [['xml', XML_URI]]);
      for (const [name, value] of raw) {
        if (name === 'xmlns') scope.set('', value);
        else if (name.startsWith('xmlns:')) {
          if (value === '') fail();
          scope.set(name.slice(6), value);
        }
      }
      const resolve = (name: string, attribute: boolean): [string, string] => {
        const colon = name.indexOf(':');
        if (colon === -1) return [attribute ? '' : (scope.get('') ?? ''), name];
        const uri = scope.get(name.slice(0, colon));
        if (uri === undefined) return fail();
        return [uri, name.slice(colon + 1)];
      };
      const [uri, local] = resolve(qname, false);
      const attrs = new Map<string, string>();
      for (const [name, value] of raw) {
        if (name === 'xmlns' || name.startsWith('xmlns:')) continue;
        const [aUri, aLocal] = resolve(name, true);
        if (aUri === XMLNS_URI) continue;
        const key = `{${aUri}}${aLocal}`;
        if (attrs.has(key)) fail();
        attrs.set(key, value);
      }
      const elem: XElem = { uri, local, attrs, children: [] };
      flushText(open);
      if (open === undefined) root = elem;
      else open.elem.children.push(elem);
      if (!selfClosing) stack.push({ qname, elem, scope, text: [] });
    } else {
      const next = src.indexOf('<', i);
      const end = next === -1 ? src.length : next;
      const chunk = src.slice(i, end);
      i = end;
      if (open === undefined) {
        if (chunk.trim() !== '') fail();
      } else {
        if (chunk.includes(']]>')) fail();
        open.text.push(expandRefs(chunk));
      }
    }
  }
  if (root === undefined || stack.length > 0) return fail();
  return root;
}

function flushText(open: Open | undefined): void {
  if (open === undefined || open.text.length === 0) return;
  const parts = open.text;
  open.text = [];
  const cdata = parts.includes('\u0000');
  const text = parts.filter((p) => p !== '\u0000').join('');
  if (text !== '' || cdata) open.elem.children.push(cdata ? `\u0000${text}` : text);
}

function close(stack: Open[]): void {
  const open = stack.pop() as Open;
  flushText(open);
  const elem = open.elem;
  const hasElements = elem.children.some((c) => typeof c !== 'string');
  // Insignificant whitespace between elements; adjacent text runs merged.
  const merged: XChild[] = [];
  for (const child of elem.children) {
    if (typeof child !== 'string') {
      merged.push(child);
      continue;
    }
    const cdata = child.startsWith('\u0000');
    const text = cdata ? child.slice(1) : child;
    if (hasElements && !cdata && text.trim() === '') continue;
    const last = merged[merged.length - 1];
    if (typeof last === 'string') merged[merged.length - 1] = last + text;
    else merged.push(text);
  }
  elem.children = merged;
}

// --- ignore entries ---------------------------------------------------------------------------

const localOf = (name: string): string => name.slice(name.indexOf(':') + 1);

function emptied(e: XElem): XElem {
  return { uri: e.uri, local: e.local, attrs: new Map(), children: [] };
}

// SPEC-Q-415 point 4: steps match local names, from below the root.
/** Applies one ignore rule to the tree, in place. Steps start below the root (section 9). */
export function dropXml(root: XElem, rule: IgnoreRule): void {
  let steps = rule.steps;
  const first = steps[0];
  if (
    first !== undefined &&
    steps.length > 1 &&
    localOf(first.name) === root.local &&
    !root.children.some((c) => typeof c !== 'string' && c.local === root.local)
  ) {
    steps = steps.slice(1);
  }
  apply(root, steps, rule);
}

function apply(parent: XElem, steps: IgnoreRule['steps'], rule: IgnoreRule): void {
  const [step, ...rest] = steps;
  if (step === undefined) return;
  const name = localOf(step.name);
  const matches = parent.children.filter(
    (c): c is XElem => typeof c !== 'string' && c.local === name,
  );
  const hits = new Set(matches.filter((_, i) => picks(step.index, i, matches.length)));
  if (rest.length > 0) {
    for (const hit of hits) apply(hit, rest, rule);
    return;
  }
  if (rule.field === undefined) {
    parent.children = rule.optional
      ? parent.children.filter((c) => typeof c === 'string' || !hits.has(c))
      : parent.children.map((c) => (typeof c !== 'string' && hits.has(c) ? emptied(c) : c));
    return;
  }
  const field = rule.field;
  for (const hit of hits) {
    if (field.startsWith('@')) {
      const local = localOf(field.slice(1));
      for (const key of [...hit.attrs.keys()]) {
        if (key.slice(key.indexOf('}') + 1) === local) hit.attrs.delete(key);
      }
      continue;
    }
    const local = localOf(field);
    hit.children = rule.optional
      ? hit.children.filter((c) => typeof c === 'string' || c.local !== local)
      : hit.children.map((c) => (typeof c !== 'string' && c.local === local ? emptied(c) : c));
  }
}

// --- compare ----------------------------------------------------------------------------------

/** A name safe for a symptom: an XML name of the file, never text or attribute values. */
const SAFE_NAME = /^[A-Za-z_][\w.-]{0,63}$/;
const named = (local: string) => (SAFE_NAME.test(local) ? ` ${local}` : '');

/** Stable text of a subtree, for the multiset compare (attribute order ignored). */
function key(node: XChild): string {
  if (typeof node === 'string') return JSON.stringify(node);
  const attrs = [...node.attrs.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return JSON.stringify([node.uri, node.local, attrs, node.children.map(key)]);
}

/**
 * The first differing element of `want` against `got`, as a symptom fragment naming the element
 * (never a value); undefined when equal. Iterative, children in order.
 */
function firstDifference(got: XElem, want: XElem): string | undefined {
  const stack: [XElem, XElem][] = [[got, want]];
  for (let pair = stack.pop(); pair !== undefined; pair = stack.pop()) {
    const [a, b] = pair;
    const at = `differs (semantic compare at element${named(b.local)})`;
    if (a.uri !== b.uri || a.local !== b.local) return at;
    if (a.attrs.size !== b.attrs.size) return at;
    for (const [k, v] of b.attrs) if (a.attrs.get(k) !== v) return at;
    if (a.children.length !== b.children.length) return at;
    const pending: [XElem, XElem][] = [];
    for (let i = 0; i < b.children.length; i++) {
      const x = a.children[i] as XChild;
      const y = b.children[i] as XChild;
      if (typeof x === 'string' || typeof y === 'string') {
        if (x !== y) return at;
      } else {
        pending.push([x, y]);
      }
    }
    // Reverse, so the first child is compared first.
    stack.push(...pending.reverse());
  }
  return undefined;
}

/** Compares two XML trees: in order, or the children of the root as a multiset. */
export function compareXmlTrees(got: XElem, want: XElem, unordered: boolean): string | undefined {
  if (!unordered) return firstDifference(got, want);
  const shell = (e: XElem): XElem => ({ ...e, children: [] });
  const head = firstDifference(shell(got), shell(want));
  if (head !== undefined) return head;
  const counts = new Map<string, number>();
  for (const child of got.children) counts.set(key(child), (counts.get(key(child)) ?? 0) + 1);
  for (const child of want.children) {
    const k = key(child);
    const left = counts.get(k) ?? 0;
    if (left === 0) {
      return typeof child === 'string'
        ? 'differs (unordered compare: text of the root has no match)'
        : `differs (unordered compare: element${named(child.local)} has no match)`;
    }
    counts.set(k, left - 1);
  }
  if (got.children.length !== want.children.length) {
    return 'differs (unordered compare: the produced file has more children of the root)';
  }
  return undefined;
}
