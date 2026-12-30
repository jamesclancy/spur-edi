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
  insert,
  insertAt,
  lit,
  readField,
  type StepPath,
  scopeAt,
  stepsIn,
} from './edit.ts';
import type { Expr, MappingGraph, Step } from './model.ts';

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
const service = (p: Place, path: string, args: Expr[]): Expr => {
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

/**
 * The raw text of a template literal whose value is `text`: backslash, backtick and `$` are
 * escaped, so user text can never end the literal or start a `${…}` (probes in the tests: `}`,
 * `*\/`, backticks, `${x}`, unbalanced brackets); line breaks, other control characters and lone
 * surrogates are escaped, so the text stays on one line and survives UTF-8.
 */
export function templateRaw(text: string): string {
  return text.replace(
    // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are escaped here
    /[\\`$\u0000-\u001f\u007f\u2028\u2029]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g,
    (c) => {
      if (c === '\\' || c === '`' || c === '$') return `\\${c}`;
      if (c === '\n') return '\\n';
      if (c === '\r') return '\\r';
      if (c === '\t') return '\\t';
      return `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`;
    },
  );
}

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
  const all = (...items: Array<Expr | EditFailure>): Expr[] | EditFailure =>
    items.find(isFailure) ?? (items as Expr[]);
  let args: Expr[] | EditFailure;
  switch (f.fn) {
    case 'fmt.date':
      if (f.from === '' || f.to === '') return fail('fmt.date needs a from and a to format');
      args = all(value(p, f.value), lit(f.from), lit(f.to));
      break;
    case 'fmt.decimal':
      if (!wholeIn(f.places, 0, 512)) return fail('Places must be a whole number from 0 to 512');
      args = all(value(p, f.value), { kind: 'lit', value: f.places });
      break;
    case 'fmt.pad': {
      if (!wholeIn(f.length, 0, 10_000)) return fail('The length must be a whole number');
      if (f.char !== undefined && f.char.length !== 1) return fail('Pad with one character');
      const side = f.side ?? 'left';
      if (side !== 'left' && side !== 'right') return fail("The side is 'left' or 'right'");
      const tail: Expr[] = [];
      if (f.char !== undefined || side === 'right') tail.push(lit(f.char ?? ' '));
      if (side === 'right') tail.push(lit(side));
      args = all(text(p, f.value, 'value to pad'), { kind: 'lit', value: f.length }, ...tail);
      break;
    }
    case 'codes.lookup':
    case 'codes.reverse':
    case 'codes.require':
      if (f.list === '') return fail('Choose a code list');
      if (f.column === '') return fail('The column is empty');
      args = all(
        lit(f.list),
        text(p, f.key, f.fn === 'codes.reverse' ? 'value' : 'key'),
        ...(f.column === undefined ? [] : [lit(f.column)]),
      );
      break;
    case 'counters.next': {
      const bad = trackingName(f.key, 'counter key');
      if (bad) return bad;
      if (f.pad !== undefined && !wholeIn(f.pad, 0, 64)) return fail('Pad must be 0 to 64');
      const reset = f.reset ?? 'never';
      if (!['never', 'daily', 'yearly'].includes(reset)) return fail('Not a counter reset');
      const opts: Array<{ key: string; value: Expr }> = [];
      if (f.pad !== undefined) opts.push({ key: 'pad', value: { kind: 'lit', value: f.pad } });
      if (reset !== 'never') opts.push({ key: 'reset', value: lit(reset) });
      args = [
        lit(f.key),
        ...(opts.length === 0 ? [] : [{ kind: 'object' as const, fields: opts }]),
      ];
      break;
    }
    case 'state.get': {
      const bad = trackingName(f.ns, 'state namespace');
      if (bad) return bad;
      args = all(lit(f.ns), text(p, f.key, 'state key'));
      break;
    }
    default:
      return fail('Not a function the canvas offers');
  }
  return isFailure(args) ? args : service(p, f.fn, args);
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
