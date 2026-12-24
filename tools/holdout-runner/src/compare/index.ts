import { createCodecRegistry, hasErrors, type Node, parseDocument } from '@spur/edi-core';
import { Decimal } from 'decimal.js';
import { parseEdi, type Segment, sniffEdi, withoutEnvelopeValues } from './edi.ts';
import type { GrammarBook } from './grammars.ts';
import { type IgnoreRule, parseIgnore, picks } from './ignore.ts';
import { compareTrees, dropTree, isFieldAddress } from './tree.ts';
import { compareXmlTrees, dropXml, parseXml } from './xml.ts';

export type CompareMode = 'byte' | 'semantic';

/** The outcome of one compare. `reason` is a symptom fragment that never quotes content. */
export type CompareResult = { equal: true } | { equal: false; reason: string };

/** The compare fields of an `expect.outbound` entry (format "Compare rules", CR-037 section 14). */
export interface CompareOptions {
  ignore?: readonly string[];
  order?: 'strict' | 'unordered';
  /** The grammar to parse with, by bundle key `<editype>/<messageType>/<version>`. */
  grammar?: string;
  /** Where `grammar` is looked up: the scenario's bundle and the shared packs. */
  grammars?: GrammarBook;
}

/** An EDI field position: `element` or `element.component`, 1-based. */
const EDI_FIELD = /^[1-9]\d*(?:\.[1-9]\d*)?$/;

const SAME: CompareResult = { equal: true };
const differs = (how: string): CompareResult => ({ equal: false, reason: how });
const registry = createCodecRegistry();

/**
 * Compares a produced outbound file with the expected one (specs/holdout-format.md "Compare
 * rules"). `byte` is exact. `semantic` parses both and compares them as trees, ignoring the
 * envelope values of the format and the `ignore` entries; `unordered` compares the messages of
 * each group, the records of csv and fixed files and the children of the XML root as multisets.
 */
export function compareFiles(
  produced: Uint8Array,
  expected: Uint8Array,
  mode: CompareMode,
  options: readonly string[] | CompareOptions = {},
): CompareResult {
  if (mode === 'byte') {
    return Buffer.from(produced).equals(Buffer.from(expected))
      ? SAME
      : differs('differs (byte compare)');
  }
  const opts: CompareOptions = isList(options) ? { ignore: options } : options;
  const rules = (opts.ignore ?? []).map(parseIgnore);
  const unordered = opts.order === 'unordered';
  if (opts.grammar !== undefined) {
    const found = opts.grammars?.(opts.grammar);
    if (found === undefined || !found.found) {
      return differs(
        found?.reason === 'invalid'
          ? `cannot be compared: grammar ${opts.grammar} does not load`
          : `cannot be compared: grammar ${opts.grammar} not in the bundle`,
      );
    }
    const editype = found.grammar.grammar.editype;
    if (editype === 'csv' || editype === 'fixed' || editype === 'xml') {
      return compareWithGrammar(produced, expected, found.grammar, rules, unordered);
    }
    // SPEC-Q-415 point 3: x12, edifact and json are read without one (CR-037 section 14); entries stay positional.
  }
  const want = Buffer.from(expected).toString('utf8');
  const got = Buffer.from(produced).toString('utf8');
  if (sniffEdi(want) !== undefined) return compareEdi(got, want, rules, unordered);
  const trimmed = want.replace(/^\uFEFF/, '').trimStart();
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) return compareJson(got, want, rules);
  if (trimmed.startsWith('<')) return compareXml(produced, expected, rules, unordered);
  return differs('cannot be compared: csv and fixed files need a grammar');
}

const isList = (o: readonly string[] | CompareOptions): o is readonly string[] => Array.isArray(o);

function compareWithGrammar(
  produced: Uint8Array,
  expected: Uint8Array,
  grammar: Parameters<typeof parseDocument>[1],
  rules: IgnoreRule[],
  unordered: boolean,
): CompareResult {
  const key = `${grammar.grammar.editype}/${grammar.grammar.messageType}/${grammar.grammar.version}`;
  if (rules.some((r) => r.field !== undefined && !isFieldAddress(r.field))) {
    return differs('cannot be compared: an ignore entry is not a field address');
  }
  const parse = (bytes: Uint8Array): Node | undefined => {
    try {
      const parsed = parseDocument(bytes, grammar, { registry });
      return hasErrors(parsed.issues) ? undefined : parsed.tree;
    } catch {
      return undefined;
    }
  };
  const b = parse(expected);
  if (b === undefined) {
    return differs(`cannot be compared: the expected file does not parse with grammar ${key}`);
  }
  const a = parse(produced);
  if (a === undefined) return differs(`differs (does not parse with grammar ${key})`);
  for (const rule of rules) {
    dropTree(a, rule);
    dropTree(b, rule);
  }
  const how = compareTrees(a, b, unordered);
  return how === undefined ? SAME : differs(how);
}

function compareXml(
  produced: Uint8Array,
  expected: Uint8Array,
  rules: IgnoreRule[],
  unordered: boolean,
): CompareResult {
  const b = parseXml(expected);
  if (b === undefined)
    return differs('cannot be compared: the expected file is not well-formed XML');
  const a = parseXml(produced);
  if (a === undefined) return differs('differs (not well-formed XML)');
  for (const rule of rules) {
    dropXml(a, rule);
    dropXml(b, rule);
  }
  const how = compareXmlTrees(a, b, unordered);
  return how === undefined ? SAME : differs(how);
}

function compareEdi(
  got: string,
  want: string,
  rules: IgnoreRule[],
  unordered: boolean,
): CompareResult {
  const a = parseEdi(got);
  const b = parseEdi(want);
  if (b === undefined)
    return differs('cannot be compared: the expected file is not well-formed EDI');
  if (a === undefined || a.editype !== b.editype) return differs('differs (not the same editype)');
  // An EDI field is positional; a named field would silently ignore nothing.
  if (rules.some((r) => r.field !== undefined && !EDI_FIELD.test(r.field))) {
    return differs('cannot be compared: an ignore entry names an EDI field that is not a position');
  }
  if ((a.una === undefined) !== (b.una === undefined) || a.una !== b.una) {
    return differs('differs (UNA service string advice)');
  }
  const optional = rules.filter((r) => r.optional === true && r.field === undefined);
  const others = rules.filter((r) => !(r.optional === true && r.field === undefined));
  const left = blank(withoutOptional(withoutEnvelopeValues(a), optional), others);
  const right = blank(withoutOptional(withoutEnvelopeValues(b), optional), others);
  if (unordered) return compareUnordered(left, right);
  if (left.length !== right.length) return differs('differs (segment count)');
  for (let i = 0; i < left.length; i++) {
    if (JSON.stringify(left[i]) !== JSON.stringify(right[i])) {
      return differs(`differs (semantic compare at segment${tagOf(right[i] as Segment)})`);
    }
  }
  return SAME;
}

/** A segment tag safe for a symptom: letters and digits as the standards name segments. */
const tagOf = (s: Segment): string => (/^[A-Z][A-Z0-9]{1,2}$/.test(s.tag) ? ` ${s.tag}` : '');

const MESSAGE_START = new Set(['ST', 'UNH']);
const MESSAGE_END = new Set(['SE', 'UNT']);

// SPEC-Q-415 point 1: counts are restated, never dropped.
/**
 * Removes the segments `?` entries name (CR-037 section 14). Their presence is not compared, so
 * the segment count of a message they left (SE01, UNT 0074) is restated as the count after the
 * removal when it was right before it; a wrong count stays wrong.
 */
function withoutOptional(segments: Segment[], rules: IgnoreRule[]): Segment[] {
  if (rules.length === 0) return segments;
  const removed = new Set<number>();
  for (const rule of rules) {
    const last = rule.steps.at(-1);
    if (last === undefined) continue;
    const at = segments.flatMap((s, i) => (s.tag === last.name ? [i] : []));
    at.forEach((index, n) => {
      if (picks(last.index, n, at.length)) removed.add(index);
    });
  }
  const out: Segment[] = [];
  let start = -1;
  let dropped = 0;
  segments.forEach((s, i) => {
    if (MESSAGE_START.has(s.tag)) {
      start = i;
      dropped = 0;
    }
    if (removed.has(i)) {
      dropped++;
      return;
    }
    if (MESSAGE_END.has(s.tag) && start !== -1 && dropped > 0) {
      const count = s.elements[0]?.[0] ?? '';
      const before = i - start + 1;
      const restated = Number(count) === before ? String(before - dropped) : `!${count}`;
      out.push({ tag: s.tag, elements: [[restated], ...s.elements.slice(1)] });
      start = -1;
      return;
    }
    if (MESSAGE_END.has(s.tag)) start = -1;
    out.push(s);
  });
  return out;
}

type Unit = { segment: Segment } | { message: Segment[] };

// SPEC-Q-415 point 6: an interchange without UNG is one group.
/** Envelope segments in place, and each run of messages between them as one group. */
function units(segments: Segment[]): Unit[] {
  const out: Unit[] = [];
  let message: Segment[] | undefined;
  for (const s of segments) {
    if (MESSAGE_START.has(s.tag)) message = [];
    if (message !== undefined) {
      message.push(s);
      if (MESSAGE_END.has(s.tag)) {
        out.push({ message });
        message = undefined;
      }
    } else {
      out.push({ segment: s });
    }
  }
  if (message !== undefined) out.push({ message });
  return out;
}

/** The messages of each group as a multiset; envelope segments and counts in place. */
function compareUnordered(left: Segment[], right: Segment[]): CompareResult {
  const groups = (list: Unit[]) => {
    const out: ({ segment: Segment } | { messages: string[] })[] = [];
    for (const u of list) {
      const last = out[out.length - 1];
      if ('message' in u) {
        const text = JSON.stringify(u.message);
        if (last !== undefined && 'messages' in last) last.messages.push(text);
        else out.push({ messages: [text] });
      } else {
        out.push(u);
      }
    }
    return out;
  };
  const a = groups(units(left));
  const b = groups(units(right));
  let group = 0;
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const x = a[i];
    const y = b[i];
    if (x === undefined || y === undefined) return differs('differs (segment count)');
    if ('segment' in y) {
      if (!('segment' in x) || JSON.stringify(x.segment) !== JSON.stringify(y.segment)) {
        return differs(`differs (semantic compare at segment${tagOf(y.segment)})`);
      }
      continue;
    }
    group++;
    if (!('messages' in x))
      return differs(`differs (unordered compare: group ${group} has no messages)`);
    const sorted = (m: string[]) => [...m].sort();
    const xs = sorted(x.messages);
    const ys = sorted(y.messages);
    if (xs.length !== ys.length || xs.some((m, j) => m !== ys[j])) {
      return differs(`differs (unordered compare: a message of group ${group} has no match)`);
    }
  }
  return SAME;
}

/** The segments with the values the rules ignore blanked. */
function blank(segments: Segment[], rules: IgnoreRule[]): Segment[] {
  let out = segments;
  for (const rule of rules) {
    const last = rule.steps.at(-1);
    if (last === undefined) continue;
    const total = out.filter((s) => s.tag === last.name).length;
    let seen = 0;
    out = out.map((s) => {
      if (s.tag !== last.name) return s;
      const hit = picks(last.index, seen++, total);
      if (!hit) return s;
      if (rule.field === undefined) return { tag: s.tag, elements: [] };
      const [element = 0, component] = rule.field.split('.').map(Number);
      const elements = s.elements.map((e, i) => {
        if (i !== element - 1) return e;
        if (component === undefined) return [];
        return e.map((c, j) => (j === component - 1 ? '' : c));
      });
      if (rule.optional !== true) return { tag: s.tag, elements };
      // `?`: the value is removed where present, so an absent one compares equal.
      const trimmed = elements.map((e) => trimEmpty(e, (c) => c === ''));
      return { tag: s.tag, elements: trimEmpty(trimmed, (e) => e.length === 0) };
    });
  }
  return out;
}

const trimEmpty = <T>(list: T[], empty: (v: T) => boolean): T[] => {
  let end = list.length;
  while (end > 0 && empty(list[end - 1] as T)) end--;
  return list.slice(0, end);
};

/** A JSON number kept as its source text, so 1.0 equals 1.00 and large values stay exact. */
class Num {
  readonly value: Decimal;
  constructor(value: Decimal) {
    this.value = value;
  }
}

type Json = null | boolean | string | Num | Json[] | { [key: string]: Json };

function parseJson(text: string): Json | undefined {
  try {
    // The reviver's context gives each number's source text (Node 24).
    return JSON.parse(text, (_key, value: unknown, context?: { source?: string }) =>
      typeof value === 'number' ? new Num(new Decimal(context?.source ?? String(value))) : value,
    ) as Json;
  } catch {
    return undefined;
  }
}

function jsonEqual(a: Json, b: Json): boolean {
  if (a instanceof Num || b instanceof Num) {
    return a instanceof Num && b instanceof Num && a.value.eq(b.value);
  }
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return a === b;
  if (Array.isArray(a) || Array.isArray(b)) {
    return (
      Array.isArray(a) &&
      Array.isArray(b) &&
      a.length === b.length &&
      a.every((v, i) => jsonEqual(v, b[i] as Json))
    );
  }
  const keys = Object.keys(a);
  if (keys.length !== Object.keys(b).length) return false;
  // Key order is ignored (format "Compare rules").
  return keys.every((k) => Object.hasOwn(b, k) && jsonEqual(a[k] as Json, b[k] as Json));
}

/** Removes what one rule ignores from a JSON tree, in place. */
function dropJson(node: Json, steps: IgnoreRule['steps'], field: string | undefined): void {
  const [step, ...rest] = steps;
  if (step === undefined || node === null || typeof node !== 'object' || node instanceof Num)
    return;
  if (Array.isArray(node)) {
    for (const item of node) dropJson(item, steps, field);
    return;
  }
  if (!Object.hasOwn(node, step.name)) return;
  const child = node[step.name] as Json;
  const targets = Array.isArray(child)
    ? child.filter((_, i) => picks(step.index, i, child.length))
    : [child];
  if (rest.length === 0) {
    if (field === undefined) {
      if (step.index === undefined || !Array.isArray(child)) delete node[step.name];
      else node[step.name] = child.filter((_, i) => !picks(step.index, i, child.length));
      return;
    }
    for (const t of targets) {
      if (t !== null && typeof t === 'object' && !Array.isArray(t) && !(t instanceof Num)) {
        delete t[field];
      }
    }
    return;
  }
  for (const t of targets) dropJson(t, rest, field);
}

function compareJson(got: string, want: string, rules: IgnoreRule[]): CompareResult {
  const b = parseJson(want);
  if (b === undefined) return differs('cannot be compared: the expected file is not valid JSON');
  const a = parseJson(got);
  if (a === undefined) return differs('differs (not valid JSON)');
  for (const rule of rules) {
    dropJson(a, rule.steps, rule.field);
    dropJson(b, rule.steps, rule.field);
  }
  return jsonEqual(a, b) ? SAME : differs('differs (semantic compare)');
}
