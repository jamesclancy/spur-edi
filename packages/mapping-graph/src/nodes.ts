// Function, action and guard nodes (WP-834, REQ-WEB-015): the canvas adds `ctx.fmt`, `ctx.codes`,
// `ctx.counters.next`, `ctx.state`, `ctx.log`, `ctx.setBusinessRef` and `ctx.emit` calls, and
// `skip` and `fail` guards, through these operations only. Like WP-833's, each is pure and returns
// a new graph or a failure that says why; the step goes exactly where the user put it (`before`,
// an index of the scope, else the end before a final `return` or `continue`), so order-bound calls
// (counters, REQ-SCR-007; business references, Q-770) print in the order the canvas shows.
//
// No user text is ever spliced into the script as code: every value the user types becomes a
// string or number literal, which the printer quotes, or the raw text of a template literal,
// escaped here so it can only be text. Names must be identifiers the scope can see. Code nodes
// stay read-only: nothing here takes or changes code. No runtime dependency (Q-970).
import {
  type Binding,
  call,
  checkName,
  type EditFailure,
  type EditResult,
  fail,
  fieldValue,
  holdsFields,
  insert,
  insertAt,
  listSteps,
  lit,
  type ObjectExpr,
  readField,
  type StepPath,
  scopeAt,
  stepAt,
  stepsIn,
  subExprs,
  templateRaw,
  withBody,
  writeOf,
} from './edit.ts';
import type { Expr, MappingGraph, Step } from './model.ts';
import { type Kind, valueKind } from './order.ts';

export { templateRaw };

/** Run context values a node can read (the coverage table's context source nodes). */
export const CONTEXT_VALUES = [
  'route.code',
  'partners.from.code',
  'partners.to.code',
  'envelope.controlRef',
  'now',
  'editype',
  'messageType',
] as const;
export type ContextValue = (typeof CONTEXT_VALUES)[number];

/** Where a node's value comes from. */
export type ValueSpec =
  /** An input field, read relative to the enclosing loop (WP-833 AC3); `required` uses `require`. */
  | { kind: 'field'; path: string; field: string; required?: boolean }
  | { kind: 'count'; path: string }
  | { kind: 'text'; text: string }
  | { kind: 'number'; value: number }
  /** A variable or loop item visible where the step goes. */
  | { kind: 'variable'; name: string }
  | { kind: 'context'; name: ContextValue }
  /** A new output document, `ctx.newDoc()`. */
  | { kind: 'newDoc' }
  | { kind: 'call'; fn: FunctionSpec };

export type FunctionSpec =
  | { fn: 'fmt.date'; value: ValueSpec; from: string; to: string }
  | { fn: 'fmt.decimal'; value: ValueSpec; places: number }
  | { fn: 'fmt.pad'; value: ValueSpec; length: number; char?: string; side?: 'left' | 'right' }
  | {
      fn: 'codes.lookup' | 'codes.reverse' | 'codes.require';
      list: string;
      key: ValueSpec;
      column?: string;
    }
  | { fn: 'counters.next'; key: string; pad?: number; reset?: 'never' | 'daily' | 'yearly' }
  | { fn: 'state.get'; ns: string; key: ValueSpec };

/** `message` texts are templates: `{name}` inserts a visible variable, `{{` is a literal `{`. */
export type ActionSpec =
  | { action: 'setBusinessRef'; value: ValueSpec }
  | { action: 'log.info' | 'log.warn'; message: string }
  | { action: 'state.set'; ns: string; key: ValueSpec; value: ValueSpec; ttlSeconds?: number }
  | { action: 'state.delete'; ns: string; key: ValueSpec }
  | {
      action: 'emit';
      doc: string;
      businessRef?: ValueSpec;
      toPartner?: string;
      filenameHint?: string;
    };

/** One test of a guard condition; a guard stops when any of its tests holds. */
export interface Condition {
  test: 'missing' | 'present' | 'equals' | 'differs';
  value: ValueSpec;
  /** The text `equals` and `differs` compare with. */
  text?: string;
}

/** What a guard does: skip the input, fail with a tenant code, or (in a loop) skip the item. */
export type GuardStop =
  | { stop: 'skip'; reason: string }
  | { stop: 'fail'; code: string; message: string }
  | { stop: 'next' };

/** Where a new step goes and what it can see there. */
interface Place {
  graph: MappingGraph;
  scope: StepPath;
  index: number;
  env: ReadonlyMap<string, Binding>;
}

const ref = (...path: string[]): Expr => ({ kind: 'ref', path });
const isFailure = <T>(r: T | EditFailure): r is EditFailure =>
  !Array.isArray(r) && (r as { kind?: string }).kind === 'failure';
const service = (p: Pick<Place, 'graph'>, path: string, args: Expr[]): Expr => {
  const parts = path.split('.');
  return call(ref(p.graph.params[1], ...parts.slice(0, -1)), parts.at(-1) as string, args);
};
const orEmpty = (e: Expr): Expr => ({ kind: 'binary', op: '??', left: e, right: lit('') });

function place(graph: MappingGraph, scope: StepPath, before?: number): Place | EditFailure {
  const body = stepsIn(graph, scope);
  if (!body) return fail('That scope is not a loop of this mapping');
  const end = insertAt(body);
  const index = before ?? end;
  if (!Number.isInteger(index) || index < 0 || index > end) {
    return fail('A step cannot go there: only before a step of the scope, never after its return');
  }
  const at = scopeAt(graph, scope, index);
  if (!at) return fail('That scope is not a loop of this mapping');
  return { graph, scope, index, env: at.env };
}

/** UTF-8 length, a lone surrogate counted as U+FFFD's 3 bytes (as the SDK runtime counts). */
function utf8(text: string): number {
  let bytes = 0;
  for (const c of text) {
    const n = c.codePointAt(0) as number;
    bytes += n < 0x80 ? 1 : n < 0x800 ? 2 : n < 0x10000 ? 3 : 4;
  }
  return bytes;
}

/** A counter key, state namespace or key the SDK accepts: 1 to 512 bytes, no `#` or `@`. */
function trackingName(text: string, what: string): EditFailure | null {
  if (text === '') return fail(`The ${what} is empty`);
  if (/[#@]/.test(text)) return fail(`The ${what} must not contain # or @`);
  if (utf8(text) > 512) return fail(`The ${what} is longer than 512 bytes`);
  return null;
}

const wholeIn = (n: number, min: number, max: number) =>
  Number.isSafeInteger(n) && n >= min && n <= max;

/** A visible variable or loop item, by name. */
function variable(p: Place, name: string): Expr | EditFailure {
  const [inn, ctx] = p.graph.params;
  if (name === inn || name === ctx || !p.env.has(name)) {
    return fail(`No variable "${name}" is visible where the step goes`);
  }
  return ref(name);
}

/** A message template: `{name}` inserts a visible variable, `{{` is a literal `{`. */
function template(p: Place, text: string): Expr | EditFailure {
  const parts: string[] = [];
  const values: Expr[] = [];
  let raw = '';
  let plain = '';
  let last = 0;
  for (const m of text.matchAll(/\{\{|\{([A-Za-z_$][\w$]*)\}/g)) {
    const before = text.slice(last, m.index);
    raw += templateRaw(before);
    plain += before;
    last = m.index + m[0].length;
    if (m[1] === undefined) {
      raw += '{';
      plain += '{';
      continue;
    }
    const v = variable(p, m[1]);
    if (isFailure(v)) return v;
    parts.push(raw);
    values.push(v);
    raw = '';
  }
  const rest = text.slice(last);
  if (values.length === 0) return lit(plain + rest);
  parts.push(raw + templateRaw(rest));
  return { kind: 'template', parts, values };
}

/** Whether a value may be null, so a string parameter needs `?? ''`. */
const nullable = (v: ValueSpec): boolean =>
  (v.kind === 'field' && !v.required) ||
  v.kind === 'variable' ||
  (v.kind === 'call' &&
    ['fmt.date', 'fmt.decimal', 'codes.lookup', 'codes.reverse', 'state.get'].includes(v.fn.fn));

/** A value for a string parameter: a nullable one falls back to `''`; numbers are refused. */
function text(p: Place, v: ValueSpec, what: string): Expr | EditFailure {
  if (v.kind === 'count' || v.kind === 'number' || v.kind === 'newDoc') {
    return fail(`The ${what} must be text`);
  }
  const e = value(p, v);
  return isFailure(e) || !nullable(v) ? e : orEmpty(e);
}

function value(p: Place, v: ValueSpec): Expr | EditFailure {
  const [inn, ctx] = p.graph.params;
  switch (v.kind) {
    case 'field': {
      const read = readField(p.graph, p.scope, { path: v.path, field: v.field });
      if (isFailure(read) || !v.required) return read;
      // `require` exists on the document only: a read relative to a loop item cannot require.
      if (read.kind !== 'call' || read.method !== 'value') {
        return fail(`A required read of ${v.path} inside its loop is not offered: read it in code`);
      }
      return { ...read, method: 'require' };
    }
    case 'count':
      return v.path === '' ? fail('A path is needed') : call(ref(inn), 'count', [lit(v.path)]);
    case 'text':
      return lit(v.text);
    case 'number':
      return Number.isFinite(v.value) ? { kind: 'lit', value: v.value } : fail('Not a number');
    case 'variable':
      return variable(p, v.name);
    case 'context': {
      if (!CONTEXT_VALUES.includes(v.name)) return fail(`"${v.name}" is not a context value`);
      if (v.name === 'now') return call(ref(ctx), 'now', []);
      if (v.name === 'editype' || v.name === 'messageType') return ref(inn, v.name);
      const read = ref(ctx, ...v.name.split('.'));
      // The envelope's control reference is optional (the coverage table's fallback node).
      return v.name === 'envelope.controlRef' ? orEmpty(read) : read;
    }
    case 'newDoc':
      return call(ref(ctx), 'newDoc', []);
    case 'call':
      return functionCall(p, v.fn);
  }
}

function functionCall(p: Place, f: FunctionSpec): Expr | EditFailure {
  let input: () => Expr | EditFailure;
  switch (f.fn) {
    case 'fmt.date':
    case 'fmt.decimal':
      input = () => value(p, f.value);
      break;
    case 'fmt.pad':
      input = () => text(p, f.value, 'value to pad');
      break;
    case 'codes.lookup':
    case 'codes.reverse':
    case 'codes.require':
      input = () => text(p, f.key, f.fn === 'codes.reverse' ? 'value' : 'key');
      break;
    case 'state.get':
      input = () => text(p, f.key, 'state key');
      break;
    default:
      input = () => fail('This function takes no input');
  }
  const args = functionArgs(f, input);
  return isFailure(args) ? args : service(p, f.fn, args);
}

/**
 * The arguments of a function call: its settings checked, and its input (`input`, asked for only
 * by a function that takes one, after its settings are checked) in its place.
 */
function functionArgs(
  f: FunctionSpec | WrapSpec,
  input: () => Expr | EditFailure,
): Expr[] | EditFailure {
  const all = (...items: Array<Expr | EditFailure>): Expr[] | EditFailure =>
    items.find(isFailure) ?? (items as Expr[]);
  switch (f.fn) {
    case 'fmt.date':
      if (f.from === '' || f.to === '') return fail('fmt.date needs a from and a to format');
      return all(input(), lit(f.from), lit(f.to));
    case 'fmt.decimal':
      if (!wholeIn(f.places, 0, 512)) return fail('Places must be a whole number from 0 to 512');
      return all(input(), { kind: 'lit', value: f.places });
    case 'fmt.pad': {
      if (!wholeIn(f.length, 0, 10_000)) return fail('The length must be a whole number');
      if (f.char !== undefined && f.char.length !== 1) return fail('Pad with one character');
      const side = f.side ?? 'left';
      if (side !== 'left' && side !== 'right') return fail("The side is 'left' or 'right'");
      const tail: Expr[] = [];
      if (f.char !== undefined || side === 'right') tail.push(lit(f.char ?? ' '));
      if (side === 'right') tail.push(lit(side));
      return all(input(), { kind: 'lit', value: f.length }, ...tail);
    }
    case 'codes.lookup':
    case 'codes.reverse':
    case 'codes.require':
      if (f.list === '') return fail('Choose a code list');
      if (f.column === '') return fail('The column is empty');
      return all(lit(f.list), input(), ...(f.column === undefined ? [] : [lit(f.column)]));
    case 'counters.next': {
      const bad = trackingName(f.key, 'counter key');
      if (bad) return bad;
      if (f.pad !== undefined && !wholeIn(f.pad, 0, 64)) return fail('Pad must be 0 to 64');
      const reset = f.reset ?? 'never';
      if (!['never', 'daily', 'yearly'].includes(reset)) return fail('Not a counter reset');
      const opts: Array<{ key: string; value: Expr }> = [];
      if (f.pad !== undefined) opts.push({ key: 'pad', value: { kind: 'lit', value: f.pad } });
      if (reset !== 'never') opts.push({ key: 'reset', value: lit(reset) });
      return [
        lit(f.key),
        ...(opts.length === 0 ? [] : [{ kind: 'object' as const, fields: opts }]),
      ];
    }
    case 'state.get': {
      const bad = trackingName(f.ns, 'state namespace');
      if (bad) return bad;
      return all(lit(f.ns), input());
    }
    default:
      return fail('Not a function the canvas offers');
  }
}

/** Builds the expression of a value where a step at index `before` of `scope` would see it. */
export function buildValue(
  graph: MappingGraph,
  edit: { scope: StepPath; value: ValueSpec; before?: number },
): Expr | EditFailure {
  const p = place(graph, edit.scope, edit.before);
  return isFailure(p) ? p : value(p, edit.value);
}

/** Adds `const name = <value>`: a function node (or any value) bound to a new variable. */
export function addBinding(
  graph: MappingGraph,
  edit: { scope: StepPath; name: string; value: ValueSpec; before?: number },
): EditResult {
  const bad = checkName(graph, edit.name);
  if (bad) return bad;
  const p = place(graph, edit.scope, edit.before);
  if (isFailure(p)) return p;
  const v = value(p, edit.value);
  if (isFailure(v)) return v;
  return insert(
    p.graph,
    p.scope,
    { kind: 'bind', name: edit.name, mutable: false, value: v },
    p.index,
  );
}

/** Adds an action step: `setBusinessRef`, a log line, a state write or delete, or an `emit`. */
export function addAction(
  graph: MappingGraph,
  edit: { scope: StepPath; action: ActionSpec; before?: number },
): EditResult {
  const p = place(graph, edit.scope, edit.before);
  if (isFailure(p)) return p;
  const a = edit.action;
  let expr: Expr | EditFailure;
  switch (a.action) {
    case 'setBusinessRef': {
      const v = text(p, a.value, 'business reference');
      expr = isFailure(v) ? v : service(p, 'setBusinessRef', [v]);
      break;
    }
    case 'log.info':
    case 'log.warn': {
      const m = template(p, a.message);
      expr = isFailure(m) ? m : service(p, a.action, [m]);
      break;
    }
    case 'state.set':
    case 'state.delete': {
      const bad = trackingName(a.ns, 'state namespace');
      if (bad) return bad;
      const key = text(p, a.key, 'state key');
      if (isFailure(key)) return key;
      const args = [lit(a.ns), key];
      if (a.action === 'state.set') {
        if (a.value.kind === 'newDoc') return fail('A document is not a state value');
        const v = value(p, a.value);
        if (isFailure(v)) return v;
        args.push(v);
        if (a.ttlSeconds !== undefined) {
          if (!wholeIn(a.ttlSeconds, 1, Number.MAX_SAFE_INTEGER)) {
            return fail('The time to live is a whole number of seconds, 1 or more');
          }
          const ttl: Expr = { kind: 'lit', value: a.ttlSeconds };
          args.push({ kind: 'object', fields: [{ key: 'ttlSeconds', value: ttl }] });
        }
      }
      expr = service(p, a.action, args);
      break;
    }
    case 'emit': {
      if (!p.env.get(a.doc)?.outputDoc) {
        return fail(`"${a.doc}" is not an output document (ctx.newDoc()) visible there`);
      }
      const fields: Array<{ key: string; value: Expr }> = [];
      for (const key of ['toPartner', 'filenameHint'] as const) {
        const v = a[key];
        if (v === '') return fail(`The ${key} is empty`);
        if (v !== undefined) fields.push({ key, value: lit(v) });
      }
      if (a.businessRef !== undefined) {
        const v = text(p, a.businessRef, 'business reference');
        if (isFailure(v)) return v;
        fields.push({ key: 'businessRef', value: v });
      }
      const doc = ref(a.doc);
      expr = service(p, 'emit', fields.length === 0 ? [doc] : [doc, { kind: 'object', fields }]);
      break;
    }
    default:
      return fail('Not an action the canvas offers');
  }
  if (isFailure(expr)) return expr;
  return insert(p.graph, p.scope, { kind: 'effect', expr }, p.index);
}

/** One condition test as an expression. */
function test(p: Place, c: Condition): Expr | EditFailure {
  const v = value(p, c.value);
  if (isFailure(v)) return v;
  switch (c.test) {
    case 'missing':
      return { kind: 'not', operand: v };
    case 'present':
      return { kind: 'not', operand: { kind: 'not', operand: v } };
    case 'equals':
    case 'differs':
      if (c.text === undefined) return fail('Give the text to compare with');
      return {
        kind: 'binary',
        op: c.test === 'equals' ? '===' : '!==',
        left: v,
        right: lit(c.text),
      };
    default:
      return fail('Not a condition the canvas offers');
  }
}

/**
 * Adds a guard: `if (<any test>) return ctx.skip(reason)`, `return ctx.fail(code, message)`, or
 * `continue` to skip a loop item.
 */
export function addGuard(
  graph: MappingGraph,
  edit: { scope: StepPath; when: Condition[]; stop: GuardStop; before?: number },
): EditResult {
  const p = place(graph, edit.scope, edit.before);
  if (isFailure(p)) return p;
  if (edit.when.length === 0) return fail('A guard needs a condition');
  let when: Expr | undefined;
  for (const c of edit.when) {
    const t = test(p, c);
    if (isFailure(t)) return t;
    when = when === undefined ? t : { kind: 'binary', op: '||', left: when, right: t };
  }
  const s = edit.stop;
  let stop: Step;
  if (s.stop === 'next') {
    if (edit.scope.length === 0) return fail('Skipping an item needs a loop');
    stop = { kind: 'continue' };
  } else {
    if (s.stop === 'fail' && s.code === '') return fail('A fail needs a tenant code');
    if (s.stop !== 'skip' && s.stop !== 'fail') return fail('Not a guard the canvas offers');
    const message = template(p, s.stop === 'skip' ? s.reason : s.message);
    if (isFailure(message)) return message;
    const args = s.stop === 'skip' ? [message] : [lit(s.code), message];
    stop = { kind: 'return', value: service(p, s.stop, args) };
  }
  return insert(p.graph, p.scope, { kind: 'guard', when: when as Expr, stop }, p.index);
}

// ---- the function palette (WP-923, REQ-WEB-023) ----

/**
 * A function the palette puts around a value: a `FunctionSpec` without its input. The input is
 * the value it is dropped on. `ctx.counters.next` takes none, so it only ever becomes a field's
 * value (through `addWrite`), never wraps one.
 */
export type WrapSpec =
  | { fn: 'fmt.date'; from: string; to: string }
  | { fn: 'fmt.decimal'; places: number }
  | { fn: 'fmt.pad'; length: number; char?: string; side?: 'left' | 'right' }
  | { fn: 'codes.lookup' | 'codes.reverse' | 'codes.require'; list: string; column?: string }
  | { fn: 'counters.next'; key: string; pad?: number; reset?: 'never' | 'daily' | 'yearly' }
  | { fn: 'state.get'; ns: string };

/**
 * The value a palette drop wraps: in the step at `at`, the value of output field `field` of its
 * write (`C507.2380` for a composite's field), or without `field` the value bound by a variable
 * step. `source` is the path, by `subExprs` index, from that value down to the one input an
 * edge stands for; empty or absent, the whole value is wrapped.
 */
export interface WrapTarget {
  at: StepPath;
  field?: string;
  source?: readonly number[];
}

/** What a function dropped on a target would take as its input (WP-923 deliverable 1). */
export interface WrapInput {
  /** The expression the function wraps, unchanged. */
  wrapped: Expr;
  /** The function's input: `wrapped`, or converted as the step form converts it. */
  input: Expr;
  /** The number of the target step, as the step list counts. */
  number: number;
}

const KIND_TEXT: Partial<Record<Kind, string>> = {
  num: 'a number',
  'dec?': 'a decimal number',
  bool: 'true or false',
  root: 'a document',
  doc: 'a record',
  'doc?': 'a record',
  list: 'a list of records',
};
const NULL: Expr = { kind: 'lit', value: null };

/**
 * The input of `fn` for `e`, converted as `buildValue` converts a value for that function: a
 * text parameter of `fmt.pad`, `ctx.codes` and `state.get` gets `?? ''` for a value that may be
 * missing; `fmt.date` and `fmt.decimal` take one that may be missing as it is. A decimal read
 * becomes text for `fmt.decimal` (`?.toFixed() ?? null`; Q-1205, decided 2026-12-31). Anything
 * else that is not text (a number, a record, true or false) is refused with the reason.
 */
function asInput(graph: MappingGraph, fn: WrapSpec['fn'], e: Expr): Expr | EditFailure {
  const kind = valueKind(graph, e);
  const missingOk = fn === 'fmt.date' || fn === 'fmt.decimal';
  if (kind === 'str') return e;
  if (kind === 'str?' || kind === 'null' || kind === null) return missingOk ? e : orEmpty(e);
  if (kind === 'dec?' && fn === 'fmt.decimal') {
    return { kind: 'binary', op: '??', left: call(e, 'toFixed', [], true), right: NULL };
  }
  return fail(`ctx.${fn} takes text, and that value is ${KIND_TEXT[kind] ?? 'not text'}`);
}

/** `e` with the expression at `path` (by `subExprs` index) replaced by `f` of it. */
function replaceAt(e: Expr, path: readonly number[], f: (x: Expr) => Expr): Expr {
  if (path.length === 0) return f(e);
  const [i, ...rest] = path as [number, ...number[]];
  const swap = (x: Expr) => replaceAt(x, rest, f);
  switch (e.kind) {
    case 'call': {
      if (e.target && i === 0) return { ...e, target: swap(e.target) };
      const k = e.target ? i - 1 : i;
      return { ...e, args: e.args.map((a, n) => (n === k ? swap(a) : a)) };
    }
    case 'object':
      return {
        ...e,
        fields: e.fields.map((x, n) => (n === i ? { ...x, value: swap(x.value) } : x)),
      };
    case 'array':
      return { ...e, items: e.items.map((x, n) => (n === i ? swap(x) : x)) };
    case 'not':
      return { ...e, operand: swap(e.operand) };
    case 'template':
      return { ...e, values: e.values.map((x, n) => (n === i ? swap(x) : x)) };
    case 'binary':
      return i === 0 ? { ...e, left: swap(e.left) } : { ...e, right: swap(e.right) };
    default:
      return e;
  }
}

/** `obj` with the value of `field` (as `fieldValue` finds it: the last key) set to `value`. */
function withFieldValue(obj: ObjectExpr, field: string, value: Expr): ObjectExpr {
  const put = (o: ObjectExpr, key: string, v: (old: Expr) => Expr): ObjectExpr => {
    const i = o.fields.findLastIndex((x) => x.key === key);
    return { ...o, fields: o.fields.map((x, n) => (n === i ? { key, value: v(x.value) } : x)) };
  };
  if (obj.fields.some((x) => x.key === field)) return put(obj, field, () => value);
  const dot = field.indexOf('.');
  return put(obj, field.slice(0, dot), (inner) =>
    withFieldValue(inner as ObjectExpr, field.slice(dot + 1), value),
  );
}

interface Located {
  number: number;
  /** The whole field or binding value, and the step with it replaced. */
  value: Expr;
  put: (value: Expr) => Step;
  wrapped: Expr;
}

/** The step, value and wrapped expression a target names, or why there is none. */
function locate(graph: MappingGraph, t: WrapTarget): Located | EditFailure {
  const step = stepAt(graph, t.at);
  if (!step) return fail('There is no step there');
  const number = listSteps(graph).find((s) => s.at.join('.') === t.at.join('.'))?.number ?? 0;
  const write = writeOf(step);
  let value: Expr;
  let put: (v: Expr) => Step;
  if (t.field !== undefined) {
    const field = t.field;
    const fields = write?.args[1];
    const current = fields?.kind === 'object' ? fieldValue(fields, field) : null;
    if (!write || fields?.kind !== 'object' || current === null) {
      return fail(`Step ${number} does not set ${field} in its own fields`);
    }
    if (holdsFields(current)) {
      return fail(`${field} holds other fields: drop the function on one of them`);
    }
    value = current;
    put = (v) => {
      const args = [write.args[0] as Expr, withFieldValue(fields, field, v)];
      const next = { ...write, args: [...args, ...write.args.slice(2)] };
      return step.kind === 'bind' ? { ...step, value: next } : ({ ...step, expr: next } as Step);
    };
  } else if (step.kind === 'bind' && !write) {
    value = step.value;
    put = (v) => ({ ...step, value: v });
  } else {
    return fail(`Choose an output field of step ${number}, or a variable`);
  }
  let wrapped = value;
  for (const i of t.source ?? []) {
    const inner = subExprs(wrapped)[i];
    if (inner === undefined) return fail(`That edge is not an input of step ${number}`);
    wrapped = inner;
  }
  return { number, value, put, wrapped };
}

/**
 * What function `fn` would wrap at a target, and the input it would take, or why it cannot go
 * there (WP-923 deliverables 1 and 2): the canvas dims a refused drop target and says why.
 */
export function wrapInput(
  graph: MappingGraph,
  edit: WrapTarget & { fn: WrapSpec['fn'] },
): WrapInput | EditFailure {
  if (edit.fn === 'counters.next') {
    return fail('ctx.counters.next takes no input: drop it on an output field');
  }
  const found = locate(graph, edit);
  if (isFailure(found)) return found;
  const input = asInput(graph, edit.fn, found.wrapped);
  if (isFailure(input)) return input;
  return { wrapped: found.wrapped, input, number: found.number };
}

/** The new value and step of a wrap, or why it is refused. */
function wrapped(
  graph: MappingGraph,
  edit: WrapTarget & { fn: WrapSpec },
): { value: Expr; step: Step } | EditFailure {
  const found = locate(graph, edit);
  if (isFailure(found)) return found;
  const target = wrapInput(graph, { ...edit, fn: edit.fn.fn });
  if (isFailure(target)) return target;
  const args = functionArgs(edit.fn, () => target.input);
  if (isFailure(args)) return args;
  const fn = service({ graph }, edit.fn.fn, args);
  const value = replaceAt(found.value, edit.source ?? [], () => fn);
  return { value, step: found.put(value) };
}

/** The value of the target's field or variable once `fn` wraps the target's input. */
export function wrappedValue(
  graph: MappingGraph,
  edit: WrapTarget & { fn: WrapSpec },
): Expr | EditFailure {
  const result = wrapped(graph, edit);
  return isFailure(result) ? result : result.value;
}

/**
 * Wraps a value in a function (WP-923 deliverable 1, REQ-WEB-023): in the write of step `at`, the
 * value of output field `field` (or, with `source`, the one input of it an edge stands for)
 * becomes the input of `fn`, inside the same write; without `field`, a variable's value. The
 * wrapped expression stays as it was, inside the call. Only that step changes (it loses its span,
 * so the printer reprints it); every other step keeps its place and text, and an order-bound
 * function runs in that step, where the canvas showed it (REQ-SCR-007, Q-770).
 */
export function wrapValue(graph: MappingGraph, edit: WrapTarget & { fn: WrapSpec }): EditResult {
  const result = wrapped(graph, edit);
  if (isFailure(result)) return result;
  const { span: _span, ...changed } = result.step;
  const i = edit.at.at(-1) as number;
  return withBody(graph, edit.at.slice(0, -1), (b) => {
    b[i] = changed as Step;
    return b;
  });
}
