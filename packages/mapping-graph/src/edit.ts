// Edit operations on the mapping graph (WP-833, REQ-WEB-015): the visual canvas changes a mapping
// only through these, never by editing text. Each takes a graph and returns a new one, or a
// failure that says why the edit would break the script; the graph given is never changed.
// Statement order is behaviour (spike finding 5), so a step goes to a defined place and a move
// never crosses a step it depends on. A step whose content changes loses its source span, so a
// span-preserving printer (WP-831) reprints it; untouched and moved steps keep theirs. Every step
// keeps its layout, which places the comments around it; no edit here changes a loop's item or
// source, so a loop keeps its head too.
// No runtime dependency (Q-970).
import { type Expr, type MappingGraph, type Step, WRITE_METHODS } from './model.ts';
import { moveConflict, movesOff, namesOf, type OrderUse, orderLabel, orderUses } from './order.ts';

/**
 * Where a step is: its index in `map`'s body, then its index in each enclosing loop's body.
 * A scope (the body a step goes into) is the path of its loop, or `[]` for `map`'s body.
 */
export type StepPath = readonly number[];

/** Why an edit was refused. */
export interface EditFailure {
  kind: 'failure';
  reason: string;
}

export type EditResult = MappingGraph | EditFailure;

export const isEditFailure = (result: EditResult | Expr): result is EditFailure =>
  result.kind === 'failure';

/** A field of the input or output tree: a section 9 path (filters allowed) and a field id. */
export interface FieldAddress {
  path: string;
  field: string;
}

/** One step with its place: `number` counts steps 1, 2, … in printed order, loop bodies included. */
export interface ListedStep {
  at: StepPath;
  number: number;
  step: Step;
}

// Internal to the package (nodes.ts builds on them); index.ts does not export them.
export const fail = (reason: string): EditFailure => ({ kind: 'failure', reason });
export const lit = (value: string): Expr => ({ kind: 'lit', value });
const ref = (name: string): Expr => ({ kind: 'ref', path: [name] });
export const call = (target: Expr, method: string, args: Expr[], optional = false): Expr => ({
  kind: 'call',
  target,
  method,
  optional,
  args,
});

/** Every step in printed order, with its path and number. */
export function listSteps(graph: MappingGraph): ListedStep[] {
  const out: ListedStep[] = [];
  const walk = (body: readonly Step[], scope: StepPath) =>
    body.forEach((step, i) => {
      const at = [...scope, i];
      out.push({ at, number: out.length + 1, step });
      if (step.kind === 'loop') walk(step.body, at);
    });
  walk(graph.body, []);
  return out;
}

/** The steps of a scope: `map`'s body for `[]`, else the body of the loop at that path. */
export function stepsIn(graph: MappingGraph, scope: StepPath): readonly Step[] | undefined {
  let body: readonly Step[] = graph.body;
  for (const i of scope) {
    const s = body[i];
    if (s?.kind !== 'loop') return undefined;
    body = s.body;
  }
  return body;
}

/** The step at `at`, or undefined. */
export function stepAt(graph: MappingGraph, at: StepPath): Step | undefined {
  if (at.length === 0) return undefined;
  return stepsIn(graph, at.slice(0, -1))?.[at.at(-1) as number];
}

/** The graph with the body of `scope` replaced; every enclosing loop loses its span. */
export function withBody(
  graph: MappingGraph,
  scope: StepPath,
  change: (body: Step[]) => Step[],
): MappingGraph {
  const rebuild = (body: readonly Step[], rest: StepPath): Step[] => {
    if (rest.length === 0) return change([...body]);
    const [i, ...deeper] = rest;
    return body.map((s, k) => {
      if (k !== i || s.kind !== 'loop') return s;
      const { span: _span, ...loop } = s;
      return { ...loop, body: rebuild(s.body, deeper) };
    });
  };
  return { ...graph, body: rebuild(graph.body, scope) };
}

// ---- names ----

const IDENTIFIER = /^[A-Za-z_$][\w$]*$/;
const RESERVED = new Set(
  (
    'arguments async await break case catch class const continue debugger default delete do ' +
    'else enum eval export extends false finally for function if implements import in ' +
    'Infinity instanceof interface let NaN new null of package private protected public ' +
    'return static super switch this throw true try typeof undefined var void while with yield'
  ).split(' '),
);
const WORD = /[A-Za-z_$][\w$]*/g;

const mentions = (text: string, name: string): boolean =>
  new RegExp(`(?<![\\w$])${name.replace(/\$/g, '\\$')}(?![\\w$])`).test(text);

/** The expressions directly inside an expression, in printed order. */
export const subExprs = (e: Expr): Expr[] => {
  switch (e.kind) {
    case 'call':
      return e.target ? [e.target, ...e.args] : e.args;
    case 'object':
      return e.fields.map((f) => f.value);
    case 'array':
      return e.items;
    case 'not':
      return [e.operand];
    case 'template':
      return e.values;
    case 'binary':
      return [e.left, e.right];
    default:
      return [];
  }
};

const stepExprs = (s: Step): Expr[] => {
  switch (s.kind) {
    case 'bind':
      return [s.value];
    case 'loop':
      return [s.over];
    case 'guard':
      return [s.when];
    case 'effect':
      return [s.expr];
    case 'return':
      return s.value ? [s.value] : [];
    default:
      return [];
  }
};

const nestedSteps = (s: Step): readonly Step[] =>
  s.kind === 'loop' ? s.body : s.kind === 'guard' ? [s.stop] : [];

/** Whether an expression refers to `name` (a reference, a bare call, or code text). */
export function exprUses(e: Expr, name: string): boolean {
  if (e.kind === 'ref' && e.path[0] === name) return true;
  if (e.kind === 'call' && e.target === null && e.method === name) return true;
  if (e.kind === 'code') return mentions(e.text, name);
  return subExprs(e).some((x) => exprUses(x, name));
}

/** Whether a step, or any step inside it, refers to `name`. */
function stepUses(s: Step, name: string): boolean {
  if (s.kind === 'code') return mentions(s.text, name);
  return (
    stepExprs(s).some((e) => exprUses(e, name)) || nestedSteps(s).some((x) => stepUses(x, name))
  );
}

/**
 * The names a step makes visible to the steps after it. A code step may declare or reassign any
 * name it mentions, so it counts as binding every word in its text.
 */
function stepBinds(s: Step): string[] {
  if (s.kind === 'bind') return [s.name];
  if (s.kind === 'code') return [...new Set(s.text.match(WORD) ?? [])];
  return [];
}

/** Every identifier the script uses or declares, so a new name never collides or shadows. */
function usedNames(graph: MappingGraph): Set<string> {
  const names = new Set<string>([...graph.params, ...(graph.preamble.match(WORD) ?? [])]);
  const expr = (e: Expr): void => {
    if (e.kind === 'ref') names.add(e.path[0] as string);
    else if (e.kind === 'code') for (const w of e.text.match(WORD) ?? []) names.add(w);
    else if (e.kind === 'call' && e.target === null) names.add(e.method);
    subExprs(e).forEach(expr);
  };
  const step = (s: Step): void => {
    if (s.kind === 'bind') names.add(s.name);
    if (s.kind === 'loop') names.add(s.item);
    if (s.kind === 'code') for (const w of s.text.match(WORD) ?? []) names.add(w);
    stepExprs(s).forEach(expr);
    nestedSteps(s).forEach(step);
  };
  graph.body.forEach(step);
  return names;
}

export function checkName(graph: MappingGraph, name: string): EditFailure | null {
  if (!IDENTIFIER.test(name) || RESERVED.has(name)) {
    return fail(`"${name}" is not a valid variable name`);
  }
  if (usedNames(graph).has(name)) return fail(`The mapping already uses the name "${name}"`);
  return null;
}

/** Names bound anywhere in the script (variables and loop items). */
export function boundNames(graph: MappingGraph): Set<string> {
  const names = new Set<string>();
  for (const { step } of listSteps(graph)) {
    if (step.kind === 'bind') names.add(step.name);
    if (step.kind === 'loop') names.add(step.item);
  }
  return names;
}

// ---- scopes ----

/**
 * What a visible name holds: the input path it selects, the output path it writes to (`''` for
 * an output document), and whether it is the output document (`ctx.newDoc()`).
 */
export interface Binding {
  input: string | null;
  output: string | null;
  outputDoc: boolean;
}

export interface Scope {
  env: Map<string, Binding>;
  /** The enclosing loops, outermost first, with the input path each one iterates. */
  loops: Array<{ item: string; input: string | null }>;
}

/** Path steps, split at `/` outside filters (a quoted filter value may hold `/` or `]`). */
function splitPath(path: string): string[] {
  const steps: string[] = [];
  let depth = 0;
  let quote: string | null = null;
  let start = 0;
  for (let i = 0; i < path.length; i++) {
    const c = path[i];
    if (quote) {
      if (c === quote) quote = null;
    } else if (depth > 0 && (c === "'" || c === '"')) quote = c;
    else if (c === '[') depth += 1;
    else if (c === ']') depth = Math.max(0, depth - 1);
    else if (c === '/' && depth === 0) {
      steps.push(path.slice(start, i));
      start = i + 1;
    }
  }
  steps.push(path.slice(start));
  return steps;
}

const plain = (step: string): string => step.split('[', 1)[0] as string;
const join = (base: string, path: string): string => (base === '' ? path : `${base}/${path}`);

/** The input path an expression selects (`SG25/LIN`), or null. */
function selection(e: Expr, env: ReadonlyMap<string, Binding>): string | null {
  if (e.kind === 'ref' && e.path.length === 1) return env.get(e.path[0] as string)?.input ?? null;
  if (e.kind === 'call' && e.target && (e.method === 'one' || e.method === 'all')) {
    const base = selection(e.target, env);
    const arg = e.args[0];
    if (base !== null && arg?.kind === 'lit' && typeof arg.value === 'string') {
      return join(base, arg.value);
    }
  }
  return null;
}

/** The output path an expression writes to (`lines/line`), or null. */
function outputPath(e: Expr, env: ReadonlyMap<string, Binding>, ctx: string): string | null {
  if (e.kind === 'ref' && e.path.length === 1) return env.get(e.path[0] as string)?.output ?? null;
  if (e.kind !== 'call' || !e.target) return null;
  if (e.method === 'newDoc' && e.target.kind === 'ref' && e.target.path.join('.') === ctx) {
    return '';
  }
  const base = WRITE_METHODS.has(e.method) ? outputPath(e.target, env, ctx) : null;
  const arg = e.args[0];
  return base !== null && arg?.kind === 'lit' && typeof arg.value === 'string'
    ? join(base, arg.value)
    : null;
}

/** Adds what step `s` binds to `env`. */
function bindStep(s: Step, env: Map<string, Binding>, ctx: string): void {
  if (s.kind !== 'bind') return;
  const v = s.value;
  const outputDoc = v.kind === 'call' && v.method === 'newDoc' && v.args.length === 0;
  const output = outputPath(v, env, ctx);
  env.set(s.name, { input: selection(v, env), output, outputDoc: outputDoc && output === '' });
}

/** The names visible before index `index` of `scope`, or null when the scope does not exist. */
export function scopeAt(graph: MappingGraph, scope: StepPath, index: number): Scope | null {
  const [inn, ctx] = graph.params;
  const env = new Map<string, Binding>([[inn, { input: '', output: null, outputDoc: false }]]);
  const loops: Scope['loops'] = [];
  const bind = (s: Step) => bindStep(s, env, ctx);
  let body: readonly Step[] = graph.body;
  for (const i of scope) {
    const loop = body[i];
    if (loop?.kind !== 'loop') return null;
    body.slice(0, i).forEach(bind);
    const input = selection(loop.over, env);
    env.set(loop.item, { input, output: null, outputDoc: false });
    loops.push({ item: loop.item, input });
    body = loop.body;
  }
  body.slice(0, index).forEach(bind);
  return { env, loops };
}

const isTerminal = (s: Step | undefined): boolean => s?.kind === 'return' || s?.kind === 'continue';

/** Where a new step goes in a body: at the end, before a final `return` or `continue`. */
export const insertAt = (body: readonly Step[]): number =>
  isTerminal(body.at(-1)) ? body.length - 1 : body.length;

/**
 * An expression that reads `path` from the input, relative to the innermost enclosing loop whose
 * item the path lies under (AC3): `sg.one('LIN')?.get('1082')` inside `for (const sg of
 * inn.all('SG25'))`, `lin.get('1082')` for the loop node itself, else `inn.<method>(path)`.
 * A step the path shares with the loop must have no qualifier filter or the loop's own: the item
 * of a loop over `NAD[3035=BY]` is not an `NAD[3035=SU]`, and the items of a loop over `NAD` are
 * not all `NAD[3035=BY]`, so such a path is read from the input with its filters.
 */
export function select(
  graph: MappingGraph,
  scope: StepPath,
  path: string,
  method: 'one' | 'all',
  field?: string,
): Expr | EditFailure {
  if (path === '' || field === '') return fail('A path and a field are needed');
  const at = scopeAt(graph, scope, 0);
  if (!at) return fail('That scope is not a loop of this mapping');
  const own = splitPath(path);
  for (const loop of [...at.loops].reverse()) {
    if (loop.input === null) continue;
    const base = splitPath(loop.input);
    const keeps = (b: string, i: number) => {
      const step = own[i] as string;
      return plain(step) === plain(b) && (step === b || step === plain(step));
    };
    if (own.length < base.length || !base.every(keeps)) continue;
    const rest = own.slice(base.length).join('/');
    const item = ref(loop.item);
    if (field !== undefined) {
      return rest === ''
        ? call(item, 'get', [lit(field)])
        : call(call(item, 'one', [lit(rest)]), 'get', [lit(field)], true);
    }
    if (rest === '') {
      return method === 'all' ? fail(`The loop already iterates ${loop.input}`) : item;
    }
    return call(item, method, [lit(rest)]);
  }
  const inn = ref(graph.params[0]);
  return field === undefined
    ? call(inn, method, [lit(path)])
    : call(inn, 'value', [lit(path), lit(field)]);
}

/** The expression that reads an input field in `scope` (relative to its loop, AC3). */
export const readField = (
  graph: MappingGraph,
  scope: StepPath,
  from: FieldAddress,
): Expr | EditFailure => select(graph, scope, from.path, 'one', from.field);

/** `step` at index `index` of `scope` (default: the end, before a final `return` or `continue`). */
export function insert(
  graph: MappingGraph,
  scope: StepPath,
  step: Step,
  index?: number,
): EditResult {
  const body = stepsIn(graph, scope);
  if (!body) return fail('That scope is not a loop of this mapping');
  const at = index ?? insertAt(body);
  return withBody(graph, scope, (b) => [...b.slice(0, at), step, ...b.slice(at)]);
}

// ---- operations ----

/** A field key that an object literal cannot hold as a plain field. */
const badKey = (field: string) => field.split('.').includes('__proto__');

/** A section 9 field address: `1004`, `C507.2005`, `C516[2].5025` (one composite level). */
const FIELD = /^[A-Za-z0-9_:@-]+(?:\[[1-9][0-9]*\])?(?:\.[A-Za-z0-9_:@-]+)?$/;

export type ObjectExpr = Extract<Expr, { kind: 'object' }>;
/** Why the field cannot join the write without replacing what it already passes. */
type Conflict = {
  conflict: string;
  /** The dropped field's own value holds other fields, so no single value may replace it. */
  own?: boolean;
};

/**
 * Whether a field's value may hold other fields: an object (a composite's sub-fields), a list
 * (repeats), or code that builds one (`{ ...b }`, `[…]`). Such a value is never replaced.
 */
export const holdsFields = (e: Expr): boolean =>
  e.kind === 'object' || e.kind === 'array' || (e.kind === 'code' && /^[[{]/.test(e.text.trim()));

/** `obj` with field `key` replaced by `value`, or `value` added at the end when it is not there. */
function setKey(obj: ObjectExpr, key: string, value: Expr): ObjectExpr | Conflict {
  const at = obj.fields.flatMap((f, i) => (f.key === key ? [i] : []));
  if (at.length > 1) return { conflict: `it sets ${key} twice` };
  const i = at[0];
  if (i === undefined) return { kind: 'object', fields: [...obj.fields, { key, value }] };
  if (holdsFields(obj.fields[i]?.value as Expr)) {
    return { conflict: `it passes ${key} as an object or list that holds other fields`, own: true };
  }
  return { kind: 'object', fields: obj.fields.map((f, k) => (k === i ? { key, value } : f)) };
}

/**
 * The object a write passes with `field` set to `value`: `{ field: value }`, or
 * `{ C507: { 2380: value } }` for a composite, merged into the write's own object. Only the
 * dropped field's own value is ever replaced, and never when it holds other fields. A composite
 * joins only an object literal: a composite passed as anything else (a variable, a call, a list,
 * a spread) would be replaced whole, so that is a conflict.
 */
function withField(obj: ObjectExpr, field: string, value: Expr): ObjectExpr | Conflict {
  const dot = field.indexOf('.');
  if (dot < 0) return setKey(obj, field, value);
  const [head, sub] = [field.slice(0, dot), field.slice(dot + 1)];
  const heads = obj.fields.filter((f) => f.key === head);
  const flat = obj.fields.some((f) => f.key === field);
  const nested = heads.some(
    (f) => f.value.kind === 'object' && f.value.fields.some((g) => g.key === sub),
  );
  if (heads.length > 1 || (flat && nested)) return { conflict: `it sets ${field} twice` };
  // A composite written with its address as the key (`'C507.2380': v`) is replaced in place.
  if (flat) return setKey(obj, field, value);
  const inner = heads[0]?.value;
  if (inner === undefined) {
    return setKey(obj, head, { kind: 'object', fields: [{ key: sub, value }] });
  }
  if (inner.kind !== 'object') {
    return { conflict: `it passes ${head} as an expression, not an object of fields` };
  }
  const merged = setKey(inner, sub, value);
  if ('conflict' in merged) return merged;
  return {
    kind: 'object',
    fields: obj.fields.map((f) => (f.key === head ? { key: head, value: merged } : f)),
  };
}

const isConflict = (r: ObjectExpr | Conflict): r is Conflict => 'conflict' in r;

/** The write call of a step (`out.set(…)`, `const sg = out.add(…)`), or null. */
export const writeOf = (s: Step): Extract<Expr, { kind: 'call' }> | null => {
  const e = s.kind === 'effect' ? s.expr : s.kind === 'bind' ? s.value : null;
  return e?.kind === 'call' && e.target && WRITE_METHODS.has(e.method) ? e : null;
};

/**
 * A write's fields with `field` set: merged into its object, a new object for a write with no
 * fields (`out.add('SG25')`), and a conflict when it passes its fields as an expression.
 */
function joinWrite(
  write: Extract<Expr, { kind: 'call' }>,
  field: string,
  value: Expr,
): ObjectExpr | Conflict {
  const fields = write.args[1];
  if (fields === undefined && write.args.length === 1) {
    return withField({ kind: 'object', fields: [] }, field, value);
  }
  if (fields?.kind !== 'object') return { conflict: 'it passes its fields as an expression' };
  return withField(fields, field, value);
}

/**
 * The value an object literal gives `field` (`1004`, `C507.2380` nested or as a flat key), or
 * null when it does not name the field. A key written twice counts as its last, as JS reads it.
 */
export function fieldValue(obj: ObjectExpr, field: string): Expr | null {
  const last = (o: ObjectExpr, key: string) => o.fields.findLast((f) => f.key === key)?.value;
  const flat = last(obj, field);
  if (flat !== undefined) return flat;
  const dot = field.indexOf('.');
  if (dot < 0) return null;
  const inner = last(obj, field.slice(0, dot));
  return inner?.kind === 'object' ? (last(inner, field.slice(dot + 1)) ?? null) : null;
}

/** The current value of `field` in a write's own fields object, or null. */
function currentValue(write: Extract<Expr, { kind: 'call' }>, field: string): Expr | null {
  const fields = write.args[1];
  return fields?.kind === 'object' ? fieldValue(fields, field) : null;
}

/**
 * How a drop combines an already-mapped field's value with the new one (WP-922, Q-1171 decided
 * 2026-12-31): `first` writes `current ?? new`, the first that is present; `join` writes
 * `` `${current ?? ''}<separator>${new ?? ''}` `` with the separator as template text (one
 * space by default, may be empty). Both are expression kinds the graph models, so the step stays
 * a canvas step and moves stay on.
 */
export type CombineForm = { form: 'first' } | { form: 'join'; separator?: string };

/** What a drop does to a field the write already sets (REQ-WEB-024). */
export type WriteMode = 'replace' | 'combine';

const orEmpty = (e: Expr): Expr =>
  e.kind === 'binary' && e.op === '??' && e.right.kind === 'lit' && e.right.value === ''
    ? e
    : { kind: 'binary', op: '??', left: e, right: lit('') };

/** The value Q-1171's combine form writes for `current` and `next`. */
export function combineValue(current: Expr, next: Expr, combine: CombineForm): Expr {
  if (combine.form === 'first') return { kind: 'binary', op: '??', left: current, right: next };
  return {
    kind: 'template',
    parts: ['', templateRaw(combine.separator ?? ' '), ''],
    values: [orEmpty(current), orEmpty(next)],
  };
}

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

type WriteCall = Extract<Expr, { kind: 'call' }>;
interface Existing {
  index: number;
  env: Map<string, Binding>;
  receiver: Expr | null;
}
interface Located {
  body: readonly Step[];
  at: Scope;
  existing: Existing | undefined;
}

/**
 * The write of `to`'s record a drop joins in `scope` (Q-1011): the step `target` when given (the
 * node dropped on, review round 3), else the one write of the record in the scope, if any.
 */
function locateWrite(
  graph: MappingGraph,
  scope: StepPath,
  to: FieldAddress,
  target: StepPath | undefined,
): Located | EditFailure {
  if (to.path === '' || to.field === '') return fail('An output path and field are needed');
  if (badKey(to.field)) return fail('A field named __proto__ cannot be written from the canvas');
  if (!FIELD.test(to.field)) return fail(`"${to.field}" is not a field address`);
  const body = stepsIn(graph, scope);
  if (!body) return fail('That scope is not a loop of this mapping');
  const end = insertAt(body);
  const at = scopeAt(graph, scope, 0) as Scope;
  const ctx = graph.params[1];
  const writes: Existing[] = [];
  for (let i = 0; i < end; i++) {
    const s = body[i] as Step;
    const write = writeOf(s);
    if (write && outputPath(write, at.env, ctx) === to.path) {
      const t = write.target as Expr;
      const docSet =
        write.method === 'set' && t.kind === 'ref' && outputPath(t, at.env, ctx) === '';
      writes.push({ index: i, env: new Map(at.env), receiver: docSet ? t : null });
    }
    bindStep(s, at.env, ctx);
  }
  if (target !== undefined) {
    const i = target.at(-1);
    const inScope = target.length === scope.length + 1 && scope.every((k, n) => target[n] === k);
    const existing = inScope ? writes.find((w) => w.index === i) : undefined;
    if (!existing) return fail(`That step is not a write of ${to.path} in this scope`);
    return { body, at, existing };
  }
  if (writes.length > 1) {
    return fail(
      `${writes.length} steps write ${to.path} here: drop the field on the one to change`,
    );
  }
  return { body, at, existing: writes[0] };
}

/** Whether a drop's target field is mapped in the write it joins (WP-922, REQ-WEB-024). */
export type WriteState =
  | { mapped: false }
  | {
      mapped: true;
      /** The field's value in that write now. */
      current: Expr;
      /** The write's step, and its number as the step list counts. */
      write: StepPath;
      number: number;
      /** The order-bound calls in the current value (counter, state read …), which replace removes. */
      removes: OrderUse[];
      /** A short name for them (`counter k`), or null. */
      removesLabel: string | null;
    };

/**
 * Whether the output field `to` is already set by the write a drop in `scope` would join (the
 * step `write` when given, as `addWrite` chooses it), and its current value. A field no step of
 * the scope sets, or that the write sets only inside an expression, is not mapped (Q-1196,
 * decided 2026-12-31: the new line overrides it at run time).
 */
export function writeState(
  graph: MappingGraph,
  edit: { scope: StepPath; to: FieldAddress; write?: StepPath },
): WriteState | EditFailure {
  const located = locateWrite(graph, edit.scope, edit.to, edit.write);
  if (isEditFailure(located as EditResult)) return located as EditFailure;
  const { body, existing } = located as Located;
  if (!existing) return { mapped: false };
  const step = body[existing.index] as Step;
  const current = currentValue(writeOf(step) as WriteCall, edit.to.field);
  if (current === null) return { mapped: false };
  const write = [...edit.scope, existing.index];
  const number = listSteps(graph).find((s) => s.at.join('.') === write.join('.'))?.number ?? 0;
  const lost: Step = { kind: 'effect', expr: current };
  return {
    mapped: true,
    current,
    write,
    number,
    removes: orderUses(lost, graph.params[1]),
    removesLabel: orderLabel(lost, graph.params[1]),
  };
}

/**
 * Adds a mapping line: a write of `value` to the output field `to` in `scope` (Q-1011, decided
 * 2026-12-29). When a step of that scope already writes the field's record, the field joins that
 * write's object. Otherwise a new step goes at the end of the scope, before a final `return` or
 * `continue`: `out.set(path, {...})` in `map`'s body, which updates the first match, and
 * `out.add(path, {...})` inside a loop, one output record per item. `out` is the output document
 * (`ctx.newDoc()`) visible there.
 *
 * WP-922 (REQ-WEB-024, Q-1171): when that write already sets the field, `mode` says what to do,
 * and without it the edit is refused, so no caller replaces a value silently. `replace` sets the
 * field to `value`, as Q-1011's join always did; `combine` sets it to Q-1171's `combine` form of
 * the current value and `value` (`first` by default). A field no write sets ignores `mode`.
 *
 * `write` is the step of the write to join: the step of the canvas node the field was dropped on
 * (review round 3). A scope often writes one record several times (DTM+137 and DTM+2), so the
 * write is chosen by its step, never by its output path. Without `write` (the keyboard form),
 * more than one write of the record in the scope is refused, as is a new write when more than one
 * output document is visible.
 *
 * When joining would replace a value that holds other fields (review round 2), the existing write
 * is left alone. In `map`'s body, if that write is a document's `set` of the record, a separate
 * `set` on the same document writes the field straight after it: `set` updates the same first
 * match and writes only the fields it names, so nothing is lost. It goes immediately after the
 * targeted write (#429 review), so a `return` or a removal of the record between them cannot skip
 * it, and a later step that sets the same field still has the last word. Anywhere else (a loop,
 * where a second `add` would add a record per item, or an `add`) the edit is refused with the
 * reason. So is a drop onto a field whose own value holds other fields (a composite or repeats),
 * which a single value cannot replace.
 *
 * SPEC-Q-1111 `repeat` (WP-836) names the repeating output group a new write inside a loop adds per
 * item, `lines` for `lines/line`: `out.add('lines').add('line', {...})`, as section 10 writes it.
 * `add` reuses the parents of its path that are there, so without it every item's record lands in
 * the first item's group. It must be the output path or a group above it; the grammar knows which
 * group repeats, so the caller (the studio) gives it.
 */
export function addWrite(
  graph: MappingGraph,
  edit: {
    scope: StepPath;
    to: FieldAddress;
    value: Expr;
    write?: StepPath;
    repeat?: string;
    mode?: WriteMode;
    combine?: CombineForm;
  },
): EditResult {
  const { scope, to, write: target, repeat } = edit;
  if (repeat !== undefined && repeat !== to.path && !to.path.startsWith(`${repeat}/`)) {
    return fail(`${repeat} is not ${to.path} or a group above it`);
  }
  const located = locateWrite(graph, scope, to, target);
  if (isEditFailure(located as EditResult)) return located as EditFailure;
  const { body, at, existing } = located as Located;
  const ctx = graph.params[1];
  let value = edit.value;
  // Every other refusal comes first, so a caller shows it before asking replace or combine.
  let unchosen: EditFailure | null = null;
  const state = existing
    ? writeState(graph, { scope, to, write: [...scope, existing.index] })
    : null;
  if (state && 'mapped' in state && state.mapped) {
    if (edit.mode === undefined) {
      unchosen = fail(
        `${to.path} · ${to.field} is already mapped in step ${state.number}: choose replace or combine`,
      );
    } else if (edit.mode === 'combine') {
      value = combineValue(state.current, value, edit.combine ?? { form: 'first' });
    }
  }
  const hiddenIn = (env: Map<string, Binding>) =>
    [...boundNames(graph)].find((n) => !env.has(n) && exprUses(value, n));
  let receiver: Expr | undefined;
  if (existing) {
    const { index } = existing;
    const merged = joinWrite(writeOf(body[index] as Step) as never, to.field, value);
    if (!isConflict(merged)) {
      const hidden = hiddenIn(existing.env);
      if (hidden !== undefined) return fail(`"${hidden}" is not visible where the write goes`);
      if (unchosen) return unchosen;
      return withBody(graph, scope, (b) => {
        const { span: _span, ...step } = b[index] as Step;
        const old = writeOf(step as Step) as WriteCall;
        const call = { ...old, args: [old.args[0] as Expr, merged, ...old.args.slice(2)] };
        b[index] =
          step.kind === 'bind' ? { ...step, value: call } : ({ ...step, expr: call } as Step);
        return b;
      });
    }
    const cannot = `The step that writes ${to.path} cannot take ${to.field}: ${merged.conflict}`;
    if (scope.length > 0 || existing.receiver === null || merged.own) {
      return fail(`${cannot}. Change that step in the code view`);
    }
    receiver = existing.receiver;
  }
  // A separate set sees what the targeted write's step binds, and nothing after it.
  const env = existing ? new Map(existing.env) : at.env;
  if (existing) bindStep(body[existing.index] as Step, env, ctx);
  const hidden = hiddenIn(env);
  if (hidden !== undefined) return fail(`"${hidden}" is not visible where the write goes`);
  if (receiver === undefined) {
    const docs = [...at.env].filter(([, b]) => b.outputDoc);
    if (docs.length > 1) {
      return fail('The mapping has more than one output document here: add this line in code');
    }
    const out = docs[0]?.[0];
    if (out === undefined) {
      return fail('The mapping creates no output document (ctx.newDoc()) before this point');
    }
    receiver = ref(out);
  }
  const method = scope.length === 0 ? 'set' : 'add';
  const fields = withField({ kind: 'object', fields: [] }, to.field, value) as ObjectExpr;
  const split = method === 'add' && repeat !== undefined && repeat !== to.path;
  const expr = split
    ? call(call(receiver, 'add', [lit(repeat)]), 'add', [
        lit(to.path.slice(repeat.length + 1)),
        fields,
      ])
    : call(receiver, method, [lit(to.path), fields]);
  const step: Step = { kind: 'effect', expr };
  if (unchosen) return unchosen;
  return insert(graph, scope, step, existing ? existing.index + 1 : undefined);
}

/** Adds `const name = …` reading a field, or selecting a node when `field` is absent. */
export function addVariable(
  graph: MappingGraph,
  edit: { scope: StepPath; name: string; from: { path: string; field?: string } },
): EditResult {
  const bad = checkName(graph, edit.name);
  if (bad) return bad;
  const value = select(graph, edit.scope, edit.from.path, 'one', edit.from.field);
  if (isEditFailure(value)) return value;
  return insert(graph, edit.scope, { kind: 'bind', name: edit.name, mutable: false, value });
}

/** Adds an empty `for (const item of ….all(path)) {}` loop, relative to an enclosing loop. */
export function addLoop(
  graph: MappingGraph,
  edit: { scope: StepPath; item: string; path: string },
): EditResult {
  const bad = checkName(graph, edit.item);
  if (bad) return bad;
  const over = select(graph, edit.scope, edit.path, 'all');
  if (isEditFailure(over)) return over;
  return insert(graph, edit.scope, { kind: 'loop', item: edit.item, over, body: [] });
}

/** Why a step cannot be removed (a later step uses a name it binds), or null. */
function removeBlocker(graph: MappingGraph, at: StepPath): string | null {
  const step = stepAt(graph, at);
  if (!step) return 'There is no step there';
  if (at.length === 1 && step.kind === 'return' && step.value !== null) {
    return "The mapping's return does not go: without it the mapping returns nothing";
  }
  const body = stepsIn(graph, at.slice(0, -1)) as readonly Step[];
  const later = body.slice((at.at(-1) as number) + 1);
  for (const name of stepBinds(step)) {
    if (later.some((s) => stepUses(s, name))) return `A later step uses ${name}`;
  }
  return null;
}

export const canRemoveStep = (graph: MappingGraph, at: StepPath): boolean =>
  removeBlocker(graph, at) === null;

/** Removes a step (a loop with its body) that no later step depends on. */
export function removeStep(graph: MappingGraph, at: StepPath): EditResult {
  const blocker = removeBlocker(graph, at);
  if (blocker) return fail(blocker);
  const i = at.at(-1) as number;
  return withBody(graph, at.slice(0, -1), (b) => [...b.slice(0, i), ...b.slice(i + 1)]);
}

/**
 * Why a step cannot move to index `to` of its body, or null. It never crosses a step it depends
 * on (a variable before its use, AC4), never passes a `return` or `continue`, and a `return` or
 * `continue` never moves, so no step becomes unreachable. WP-834: it never crosses a step it
 * cannot swap with without changing what a run does (`moveConflict` in order.ts).
 */
function moveBlocker(graph: MappingGraph, at: StepPath, to: number): string | null {
  const step = stepAt(graph, at);
  if (!step) return 'There is no step there';
  const body = stepsIn(graph, at.slice(0, -1)) as readonly Step[];
  const from = at.at(-1) as number;
  if (!Number.isInteger(to) || to < 0 || to >= body.length || to === from) {
    return 'The step cannot move there';
  }
  if (isTerminal(step)) return 'A return or continue step does not move';
  // The spec owner's rule (WP-834): only scripts made entirely of canvas steps allow moves.
  const off = movesOff(graph);
  if (off) return off;
  const passed = to < from ? body.slice(to, from) : body.slice(from + 1, to + 1);
  const names = namesOf(graph);
  for (const other of passed) {
    if (to > from && isTerminal(other)) return 'A step cannot move past a return or continue';
    const [first, second] = to < from ? [other, step] : [step, other];
    const name = stepBinds(first).find((n) => stepUses(second, n));
    if (name !== undefined) return `The step would cross the use of ${name}`;
    // WP-834 deliverable 3: a move never changes what a run does (order-bound calls, guards,
    // steps that may fail, code).
    const bound = moveConflict(step, other, names);
    if (bound) return `The step would swap places with ${bound}. Reorder them in the code view`;
  }
  return null;
}

export const canMoveStep = (graph: MappingGraph, at: StepPath, to: number): boolean =>
  moveBlocker(graph, at, to) === null;

/** Moves a step to index `to` of the same body; it keeps its source span and note. */
export function moveStep(graph: MappingGraph, at: StepPath, to: number): EditResult {
  const blocker = moveBlocker(graph, at, to);
  if (blocker) return fail(blocker);
  const from = at.at(-1) as number;
  return withBody(graph, at.slice(0, -1), (b) => {
    const [moved] = b.splice(from, 1);
    b.splice(to, 0, moved as Step);
    return b;
  });
}

/** Where a step may be dragged in its body (WP-921), by the same rule as `moveStep`. */
export interface MoveTargets {
  /** The indexes of the step's body `canMoveStep` allows, in order. */
  allowed: number[];
  /** Every other index but the step's own, with the reason `moveStep` refuses it. */
  refused: Array<{ to: number; reason: string }>;
}

/**
 * The drop places of the step at `at` (WP-921 deliverable 1): the canvas and the step list mark
 * the allowed ones and explain the refused ones, so the move rule has one copy, `moveBlocker`.
 * A step that is not there has none.
 */
export function moveTargets(graph: MappingGraph, at: StepPath): MoveTargets {
  const targets: MoveTargets = { allowed: [], refused: [] };
  const body = stepsIn(graph, at.slice(0, -1));
  if (!body || !stepAt(graph, at)) return targets;
  for (let to = 0; to < body.length; to++) {
    if (to === at.at(-1)) continue;
    const reason = moveBlocker(graph, at, to);
    if (reason === null) targets.allowed.push(to);
    else targets.refused.push({ to, reason });
  }
  return targets;
}
