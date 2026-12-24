import { Decimal } from 'decimal.js';
import { parseEdi, type Segment, sniffEdi, withoutEnvelopeValues } from './edi.ts';
import { type IgnoreRule, parseIgnore, picks } from './ignore.ts';

export type CompareMode = 'byte' | 'semantic';

/** The outcome of one compare. `reason` is a symptom fragment that never quotes content. */
export type CompareResult = { equal: true } | { equal: false; reason: string };

/** An EDI field position: `element` or `element.component`, 1-based. */
const EDI_FIELD = /^[1-9]\d*(?:\.[1-9]\d*)?$/;

const SAME: CompareResult = { equal: true };
const differs = (how: string): CompareResult => ({ equal: false, reason: how });

/**
 * Compares a produced outbound file with the expected one (specs/holdout-format.md "Compare
 * rules"). `byte` is exact. `semantic` parses both and compares them as trees, ignoring the
 * envelope values of the format and the `ignore` entries.
 */
export function compareFiles(
  produced: Uint8Array,
  expected: Uint8Array,
  mode: CompareMode,
  ignore: readonly string[] = [],
): CompareResult {
  if (mode === 'byte') {
    return Buffer.from(produced).equals(Buffer.from(expected))
      ? SAME
      : differs('differs (byte compare)');
  }
  const rules = ignore.map(parseIgnore);
  const want = Buffer.from(expected).toString('utf8');
  const got = Buffer.from(produced).toString('utf8');
  if (sniffEdi(want) !== undefined) return compareEdi(got, want, rules);
  const trimmed = want.trimStart();
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) return compareJson(got, want, rules);
  // SPEC-Q-286 point 3: xml, csv and fixed need the leg's grammar (WP-314b).
  return differs('cannot be compared semantically (editype not supported by this runner yet)');
}

function compareEdi(got: string, want: string, rules: IgnoreRule[]): CompareResult {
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
  const left = blank(withoutEnvelopeValues(a), rules);
  const right = blank(withoutEnvelopeValues(b), rules);
  if (left.length !== right.length) return differs('differs (segment count)');
  for (let i = 0; i < left.length; i++) {
    if (JSON.stringify(left[i]) !== JSON.stringify(right[i]))
      return differs('differs (semantic compare)');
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
      return { tag: s.tag, elements };
    });
  }
  return out;
}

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
