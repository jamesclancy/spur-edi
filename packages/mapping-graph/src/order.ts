// What a step may do, so a move never changes what a run does (WP-834 deliverable 3). Order-bound
// calls give a different result when two of them swap places: counter calls (REQ-SCR-007,
// numbered per key), state reads and writes of one key, `setBusinessRef` and `emit` (Q-770),
// `chain`, log lines, and writes to one output document (record order, overwrites, removals).
// Steps that may stop the run or the item (guards, returns, `ctx.skip`, `ctx.fail`) and steps
// that may fail decide whether the steps around them run, so they swap only with steps that do
// nothing visible and cannot fail. Calls this analysis cannot follow swap only with steps that
// read nothing. Code is stricter (the spec owner's rule; `movesOff` below): code, or a call the
// canvas cannot follow, anywhere in the script turns every move off. The code and opaque rules
// here stay as a second line of defence and for the order labels. A run that fails keeps its log lines and drops everything else; a
// run that skips keeps its log, counter and state calls (the script runtime's result). Known
// limit: an output write on a field shape mismatch and a call over the side-effect limits throw
// too, but count as unable to fail; on a run that fails in both orders, the error reported (or
// a log line before it) may then differ, while outputs and committed data cannot.
// No runtime dependency (Q-970).
import type { Expr, MappingGraph, Step } from './model.ts';

/** The expressions directly inside a template, operator, object or array. */
const subExprs = (e: Expr): Expr[] =>
  e.kind === 'template'
    ? e.values
    : e.kind === 'binary'
      ? [e.left, e.right]
      : e.kind === 'not'
        ? [e.operand]
        : e.kind === 'object'
          ? e.fields.map((f) => f.value)
          : e.kind === 'array'
            ? e.items
            : [];

/** One order-bound call a step makes. `key` is null when it is not a literal (any key). */
export interface OrderUse {
  kind: 'counter' | 'state' | 'businessRef' | 'emit' | 'chain' | 'log' | 'doc';
  key: string | null;
  write: boolean;
}

/** What a step may do. */
interface Effects {
  uses: OrderUse[];
  /** May end the run or the item early without an error. */
  stops: boolean;
  /** May throw for some input. */
  fails: boolean;
  /** Code, a call this analysis does not know, or a write to the input: may do anything. */
  opaque: boolean;
  /** Reads a variable or a document. */
  reads: boolean;
  /** Reads the clock (`ctx.now()`): never inert, but conflicts with nothing. */
  clock: boolean;
}

/** What a value is, as far as moves need to know. `root` is a Doc, `doc` a DocNode. */
export type Kind =
  'str' | 'str?' | 'num' | 'bool' | 'null' | 'dec?' | 'root' | 'doc' | 'doc?' | 'list';

/** The names of a mapping: their kinds and the output document each belongs to. */
export interface Names {
  inn: string;
  ctx: string;
  kinds: Map<string, Kind | null>;
  /** The output document (its `ctx.newDoc()` variable) a value belongs to; '' is the input. */
  docs: Map<string, string | null>;
}

const NAME = '(?!__proto__\\b)[A-Za-z0-9_:@-]+';
const FIELD = new RegExp(`^${NAME}(\\.${NAME})?$`);
const PLAIN = new RegExp(`^${NAME}$`);
const STEP = `${NAME}(\\[${NAME}(\\.${NAME})?!?=[^\\]'"=][^\\]]*\\])*(\\[([1-9]\\d{0,8}|last)\\])?`;
const READ_PATH = new RegExp(`^${STEP}(/${STEP})*$`);
const WRITE_PATH = new RegExp(`^${NAME}(/${NAME})*$`);
/**
 * The `ctx.fmt` and `ctx.codes` calls the canvas models (nodes.ts), exactly: any other path, such
 * as `ctx.fmt.constructor.constructor(…)` (the Function constructor), is opaque (review round 5).
 */
const MODELLED = new Set([
  'fmt.date',
  'fmt.decimal',
  'fmt.pad',
  'codes.lookup',
  'codes.reverse',
  'codes.require',
]);
/** Object keys a conversion or the runtime may call, so a literal holding one is opaque. */
const HOOKS = new Set(['toString', 'valueOf', 'toJSON', '__proto__', 'constructor', 'prototype']);
const CONTEXT: Record<string, Kind> = {
  'route.code': 'str',
  'partners.from.code': 'str',
  'partners.to.code': 'str',
  'envelope.controlRef': 'str?',
};
/** What `Doc` (root) and `DocNode` methods return (the script runtime's doc.ts). */
const ROOT: Record<string, Kind> = {
  one: 'doc?',
  all: 'list',
  count: 'num',
  value: 'str?',
  require: 'str',
  decimal: 'dec?',
  add: 'doc',
  set: 'doc',
};
const NODE: Record<string, Kind> = {
  get: 'str?',
  one: 'doc?',
  all: 'list',
  add: 'doc',
  set: 'doc',
};
const SCALAR: ReadonlySet<Kind | null> = new Set(['str', 'str?', 'num', 'null', 'dec?']);
const DOCS: ReadonlySet<Kind | null> = new Set(['root', 'doc']);

const text = (e: Expr | undefined): string | null =>
  e?.kind === 'lit' && typeof e.value === 'string' ? e.value : null;
const matches = (e: Expr | undefined, re: RegExp) => re.test(text(e) ?? '\0');
const isInt = (e: Expr | undefined, min: number, max: number) =>
  e?.kind === 'lit' &&
  Number.isInteger(e.value) &&
  Number(e.value) >= min &&
  Number(e.value) <= max;
/** A literal counter key or state name the runtime accepts (services.ts `trackingName`). */
const trackingName = (e: Expr | undefined) => {
  const t = text(e);
  // At most 3 UTF-8 bytes per UTF-16 unit, so this stays within the 512-byte limit.
  return t !== null && t !== '' && !/[#@]/.test(t) && t.length * 3 <= 512;
};
/** A literal options object holding only the given checks. */
const options = (e: Expr | undefined, checks: Record<string, (v: Expr) => boolean>) =>
  e === undefined ||
  (e.kind === 'object' && e.fields.every((f) => checks[f.key]?.(f.value) === true));
const words = (t: string, word: string) => new RegExp(`(?<![\\w$])${word}(?![\\w$])`).test(t);

/** Every kind at any key: what code that may call anything (or is handed `ctx`) may do. */
const ANYTHING: OrderUse[] = [
  { kind: 'counter', key: null, write: true },
  { kind: 'state', key: null, write: true },
  { kind: 'businessRef', key: null, write: true },
  { kind: 'emit', key: null, write: true },
  { kind: 'chain', key: null, write: true },
  { kind: 'log', key: null, write: true },
  { kind: 'doc', key: null, write: true },
];
const SERVICE: Record<string, string> = {
  counter: 'counters',
  businessRef: 'setBusinessRef',
  log: 'log',
  doc: 'out',
};

/** What code text may do: each service it names, everything when `ctx` is passed on whole. */
function codeUses(t: string, ctx: string): OrderUse[] {
  if (new RegExp(`(?<![\\w$.])${ctx.replace(/\$/g, '\\$')}(?![\\w$]|\\s*\\??\\.)`).test(t)) {
    return ANYTHING;
  }
  // Code may write any output document it can reach, so it counts as a write to every one.
  return ANYTHING.filter((u) => u.kind === 'doc' || words(t, SERVICE[u.kind] ?? u.kind));
}

/** The kind of a value, or null when it is not known. */
function kindOf(e: Expr, n: Names): Kind | null {
  switch (e.kind) {
    case 'lit':
      return typeof e.value === 'string'
        ? 'str'
        : typeof e.value === 'number'
          ? 'num'
          : e.value === null
            ? 'null'
            : 'bool';
    case 'ref': {
      const [root, ...rest] = e.path;
      if (root === n.inn) {
        if (rest.length === 0) return 'root';
        return rest.length === 1 && ['editype', 'messageType'].includes(rest[0] as string)
          ? 'str'
          : null;
      }
      if (root === n.ctx) return CONTEXT[rest.join('.')] ?? null;
      return rest.length === 0 ? (n.kinds.get(root as string) ?? null) : null;
    }
    case 'template':
      return 'str';
    case 'not':
      return 'bool';
    case 'binary': {
      if (e.op === '===' || e.op === '!==') return 'bool';
      const [l, r] = [kindOf(e.left, n), kindOf(e.right, n)];
      if (e.op === '??') return l === 'null' || l === r || l === `${r}?` ? r : null;
      return e.op === '+' && (l === 'str' || r === 'str') ? 'str' : null;
    }
    case 'call': {
      const t = e.target;
      if (t?.kind === 'ref' && t.path[0] === n.ctx) {
        const service = t.path.slice(1).join('.');
        if (service === '' && e.method === 'newDoc') return 'root';
        if (service === 'fmt' || service === 'counters') return 'str';
        if (service === 'codes') return e.method === 'require' ? 'str' : 'str?';
        return null;
      }
      const receiver = t ? kindOf(t, n) : null;
      if (!DOCS.has(receiver) && !(receiver === 'doc?' && e.optional)) return null;
      const kind = (receiver === 'root' ? ROOT : NODE)[e.method] ?? null;
      return receiver === 'doc?' && kind !== null && !kind.endsWith('?') ? null : kind;
    }
    default:
      return null;
  }
}

/**
 * What a value of `graph` is, as far as the function palette needs to know (WP-923): `str`, `str?`
 * (may be null), `num`, `dec?`, `bool`, `null`, a document node or list, or null when not known.
 * `ctx.fmt.date` and `ctx.fmt.decimal` may give null, which a move does not need to know.
 */
export function valueKind(graph: MappingGraph, e: Expr): Kind | null {
  const ctx = graph.params[1];
  const t = e.kind === 'call' ? e.target : null;
  if (t?.kind === 'ref' && t.path.join('.') === `${ctx}.fmt` && e.kind === 'call') {
    if (e.method === 'date' || e.method === 'decimal') return 'str?';
  }
  return kindOf(e, namesOf(graph));
}

/** The output document a value belongs to ('' the input, null unknown), or 'new' for newDoc. */
function docOf(e: Expr, n: Names): string | null {
  if (e.kind === 'ref' && e.path.length === 1) {
    return e.path[0] === n.inn ? '' : (n.docs.get(e.path[0] as string) ?? null);
  }
  if (e.kind !== 'call' || !e.target) return null;
  if (e.target.kind === 'ref' && e.target.path.join('.') === n.ctx && e.method === 'newDoc') {
    return 'new';
  }
  return ['one', 'all', 'add', 'set'].includes(e.method) ? docOf(e.target, n) : null;
}

/** Fields the runtime writes without throwing: scalars, and composites of scalars. */
function writableFields(e: Expr | undefined, n: Names, composite = true): boolean {
  if (e?.kind !== 'object') return false;
  return e.fields.every((f) =>
    f.value.kind === 'object'
      ? composite && PLAIN.test(f.key) && writableFields(f.value, n, false)
      : (composite ? FIELD : PLAIN).test(f.key) && SCALAR.has(kindOf(f.value, n)),
  );
}

function exprEffects(e: Expr, n: Names, out: Effects): void {
  const sub = (x: Expr) => exprEffects(x, n, out);
  switch (e.kind) {
    case 'lit':
      return;
    case 'ref': {
      const [root, ...rest] = e.path;
      if (root === n.ctx) {
        if (rest.length === 0)
          Object.assign(out, { opaque: true, uses: [...out.uses, ...ANYTHING] });
        // A context value the canvas does not model (`ctx.fmt`, `ctx.fmt.constructor`) is opaque.
        else if (!(rest.join('.') in CONTEXT)) out.opaque = true;
        return;
      }
      out.reads = true;
      // A name the script never binds may not exist (a ReferenceError).
      if (root !== n.inn && !n.kinds.has(root as string)) out.fails = true;
      // `sg.rec` reads a property of a node; anything else may read one of null or undefined.
      const of = kindOf({ kind: 'ref', path: [root as string] }, n);
      if (rest.length > 1 || (rest.length === 1 && !DOCS.has(of))) out.fails = true;
      return;
    }
    case 'template':
    case 'binary':
    case 'not':
    case 'object':
    case 'array':
      for (const x of subExprs(e)) sub(x);
      if (e.kind === 'object' && e.fields.some((f) => HOOKS.has(f.key))) out.opaque = true;
      // Text conversion throws for some values (a Symbol, an object without a prototype), so a
      // template or `+` over a value of unknown kind may fail.
      if (e.kind === 'template' || (e.kind === 'binary' && e.op === '+')) {
        if (subExprs(e).some((x) => kindOf(x, n) === null)) out.fails = true;
      }
      return;
    case 'code':
      Object.assign(out, { opaque: true, fails: true, stops: true, reads: true });
      out.uses.push(...codeUses(e.text, n.ctx));
      return;
    case 'call':
      for (const x of e.args) sub(x);
      callEffects(e, n, out);
  }
}

function callEffects(e: Extract<Expr, { kind: 'call' }>, n: Names, out: Effects): void {
  const [a, b, c, d] = e.args;
  const use = (kind: OrderUse['kind'], key: string | null, write: boolean) =>
    out.uses.push({ kind, key, write });
  const t = e.target;
  if (t === null) {
    out.opaque = true;
    return;
  }
  if (t.kind === 'ref' && t.path[0] === n.ctx) {
    const at = `${t.path.slice(1).join('.')}.${e.method}`;
    const str = (x: Expr | undefined) => x !== undefined && kindOf(x, n) === 'str';
    let ok = false;
    if (at === '.newDoc') ok = e.args.length === 0;
    else if (at === '.now') ok = out.clock = true;
    else if (at === '.setBusinessRef') {
      use('businessRef', null, true);
      ok = e.args.length === 1 && str(a);
    } else if (at === '.emit' || at === '.chain') {
      // Both may fail for any input: the document limit, the chain depth.
      use(at === '.emit' ? 'emit' : 'chain', null, true);
    } else if (at === '.skip' || at === '.fail') out.stops = true;
    else if (at === 'counters.next') {
      use('counter', text(a), true);
      const reset = (v: Expr) => ['never', 'daily', 'yearly'].includes(text(v) ?? '');
      ok = trackingName(a) && options(b, { pad: (v) => isInt(v, 0, 64), reset }) && !c;
    } else if (at === 'state.get' || at === 'state.set' || at === 'state.delete') {
      const key = text(a) !== null && text(b) !== null ? JSON.stringify([text(a), text(b)]) : null;
      use('state', key, at !== 'state.get');
      // A state value or a key from the input may be too long or hold `#` or `@`.
      const value = at === 'state.set' ? c?.kind === 'lit' : c === undefined;
      const ttl = (v: Expr) => isInt(v, 1, Number.MAX_SAFE_INTEGER);
      ok = trackingName(a) && trackingName(b) && value && options(d, { ttlSeconds: ttl });
    } else if (at === 'log.info' || at === 'log.warn') {
      use('log', null, true);
      ok = e.args.length === 1 && str(a);
    } else if (!MODELLED.has(at)) out.opaque = true;
    // `ctx.fmt` and `ctx.codes` may fail for some input (a bad date, a key over the bridge's
    // length limit, a missing code), so they are never inert.
    if (!ok) out.fails = true;
    return;
  }
  exprEffects(t, n, out);
  const receiver = kindOf(t, n);
  const doc = docOf(t, n);
  const nullable = receiver === 'doc?';
  if (!DOCS.has(receiver) && !nullable) {
    out.opaque = true;
    return;
  }
  if (nullable && !e.optional) out.fails = true;
  const output = doc !== null && doc !== '' ? doc : null;
  const node = receiver !== 'root';
  if (['one', 'all', 'count', 'value', 'get', 'require', 'decimal'].includes(e.method)) {
    // A document this cannot trace (an alias through `??`, a reassigned `let`, a value from code
    // or a call) may be any output document: the read counts as a read of all of them.
    if (doc === null) use('doc', null, false);
    else if (output) use('doc', output, false);
    const known = e.method in (node ? NODE : ROOT);
    const field = ['value', 'require', 'decimal'].includes(e.method);
    const args = field
      ? matches(a, READ_PATH) && matches(b, FIELD) && !c
      : matches(a, e.method === 'get' ? FIELD : READ_PATH) && !b;
    if (!known || !args || e.method === 'require' || e.method === 'decimal') out.fails = true;
    return;
  }
  if (!['add', 'set', 'remove'].includes(e.method) || output === null) {
    // A write to the input, to a document of unknown origin, or a method this does not know.
    out.opaque = true;
    return;
  }
  use('doc', output, true);
  const ok =
    e.method === 'remove'
      ? node
        ? e.args.length === 0
        : matches(a, WRITE_PATH) && !b
      : node && e.method === 'set'
        ? matches(a, FIELD) && SCALAR.has(b ? kindOf(b, n) : null) && !c
        : matches(a, WRITE_PATH) &&
          (b === undefined ? e.method === 'add' : writableFields(b, n)) &&
          !c;
  if (!ok) out.fails = true;
}

const none = (): Effects => ({
  uses: [],
  stops: false,
  fails: false,
  opaque: false,
  reads: false,
  clock: false,
});

/** Whether a step may end the run (not just the item) early: a return, or anything stopping. */
function escapes(s: Step, n: Names): boolean {
  if (s.kind === 'continue') return false;
  if (s.kind === 'return' || s.kind === 'code') return true;
  if (s.kind === 'guard') return s.stop.kind !== 'continue' || effects(s, n).opaque;
  if (s.kind === 'loop') return s.body.some((x) => escapes(x, n)) || effects(s, n).opaque;
  return effects(s, n).stops;
}

function effects(s: Step, n: Names): Effects {
  const out = none();
  switch (s.kind) {
    case 'code':
      Object.assign(out, { opaque: true, fails: true, stops: true, reads: true });
      out.uses.push(...codeUses(s.text, n.ctx));
      break;
    case 'bind':
      exprEffects(s.value, n, out);
      break;
    case 'effect':
      exprEffects(s.expr, n, out);
      break;
    case 'loop': {
      exprEffects(s.over, n, out);
      // Only a list from a document read is known to iterate without throwing.
      if (kindOf(s.over, n) !== 'list') out.fails = true;
      for (const x of s.body) {
        const inner = effects(x, n);
        out.uses.push(...inner.uses);
        out.fails ||= inner.fails;
        out.opaque ||= inner.opaque;
        out.clock ||= inner.clock;
      }
      out.reads = true;
      out.stops = s.body.some((x) => escapes(x, n));
      break;
    }
    case 'guard': {
      exprEffects(s.when, n, out);
      const stop = effects(s.stop, n);
      out.uses.push(...stop.uses);
      out.opaque ||= stop.opaque;
      out.stops = true;
      break;
    }
    case 'return':
      if (s.value) exprEffects(s.value, n, out);
      out.stops = true;
      break;
    case 'continue':
      out.stops = true;
      break;
  }
  return out;
}

// The spec owner's rule (WP-834, after review round 4): moves are for scripts made only of steps
// the canvas models. Code, or a call the canvas cannot follow, can reach names and state in ways a
// step list cannot see (a closure, `eval`, a shadowed `inn`, a getter installed on a prototype),
// so its presence alone turns every move off; no code text is read. A name bound twice, or a
// parameter's name bound again, cannot be traced either. This trades flexibility for safety;
// WP-835 may relax it with a parser-based analysis.

/** Every expression of a step, the steps inside it included. */
function stepExprs(s: Step): Expr[] {
  const all: Expr[] = [];
  const add = (e: Expr): void => {
    all.push(e);
    if (e.kind === 'call') {
      if (e.target) add(e.target);
      for (const a of e.args) add(a);
    } else for (const x of subExprs(e)) add(x);
  };
  if (s.kind === 'bind') add(s.value);
  else if (s.kind === 'effect') add(s.expr);
  else if (s.kind === 'return' && s.value) add(s.value);
  else if (s.kind === 'guard') {
    add(s.when);
    all.push(...stepExprs(s.stop));
  } else if (s.kind === 'loop') {
    add(s.over);
    for (const x of s.body) all.push(...stepExprs(x));
  }
  return all;
}

/** Whether a step is, or holds, code: a code step, a code expression, or code in its body. */
function holdsCode(s: Step): boolean {
  if (s.kind === 'code') return true;
  if (s.kind === 'loop' && s.body.some(holdsCode)) return true;
  if (s.kind === 'guard' && holdsCode(s.stop)) return true;
  return stepExprs(s).some((e) => e.kind === 'code');
}

export const MOVES_OFF =
  "Moves are off because this script has code steps, or names or calls the canvas can't check. " +
  'Reorder steps in the code view.';

/**
 * Why no step of this mapping may move, or null: the script has a step that is or holds code, a
 * call the canvas cannot follow (anything the analysis counts as opaque), or a step that binds a
 * parameter's name or a name bound elsewhere.
 */
export function movesOff(graph: MappingGraph): string | null {
  const bound: string[] = [];
  const walk = (body: readonly Step[]) => {
    for (const s of body) {
      if (s.kind === 'bind') bound.push(s.name);
      if (s.kind === 'loop') {
        bound.push(s.item);
        walk(s.body);
      }
    }
  };
  walk(graph.body);
  const twice = bound.some((name, i) => graph.params.includes(name) || bound.indexOf(name) !== i);
  const names = namesOf(graph);
  const unchecked = graph.body.some((s) => holdsCode(s) || effects(s, names).opaque);
  return twice || unchecked ? MOVES_OFF : null;
}

/** The kinds and documents of every name a mapping binds (a name bound twice is unknown). */
export function namesOf(graph: MappingGraph): Names {
  const [inn, ctx] = graph.params;
  const n: Names = { inn, ctx, kinds: new Map(), docs: new Map() };
  const bind = (name: string, kind: Kind | null, doc: string | null) => {
    const again = n.kinds.has(name);
    n.kinds.set(name, again ? null : kind);
    n.docs.set(name, again ? null : doc);
  };
  const walk = (body: readonly Step[]) => {
    for (const s of body) {
      if (s.kind === 'bind') {
        const doc = docOf(s.value, n);
        // A `let` may be reassigned by code, so only its document is known, not its kind.
        bind(s.name, s.mutable ? null : kindOf(s.value, n), doc === 'new' ? s.name : doc);
      } else if (s.kind === 'loop') {
        bind(s.item, kindOf(s.over, n) === 'list' ? 'doc' : null, docOf(s.over, n));
        walk(s.body);
      }
    }
  };
  walk(graph.body);
  return n;
}

const sameKey = (a: OrderUse, b: OrderUse) => a.key === null || b.key === null || a.key === b.key;

/** Whether swapping two calls changes the result, and why. */
function conflict(a: OrderUse, b: OrderUse): string | null {
  if (a.kind === 'counter' && b.kind === 'counter' && sameKey(a, b)) {
    return 'two counter calls with the same key: their order decides which number each gets';
  }
  if (a.kind === 'state' && b.kind === 'state' && sameKey(a, b) && (a.write || b.write)) {
    return 'a state write and another read or write of the same key';
  }
  const kinds = new Set([a.kind, b.kind]);
  if (kinds.has('businessRef') && (kinds.size === 1 || kinds.has('emit'))) {
    return 'setBusinessRef and an emit or another setBusinessRef: their order decides the business references (Q-770)';
  }
  if (kinds.size > 1) {
    return null;
  }
  if (a.kind === 'emit') return 'two emits: their order is the order of the documents';
  if (a.kind === 'chain')
    return 'two chain calls: their order is the order of the chained documents';
  if (a.kind === 'log') return 'two log lines: their order is the order of the run log';
  if (a.kind === 'doc' && sameKey(a, b) && (a.write || b.write)) {
    return 'a write to an output document and another write or read of it: their order decides its records';
  }
  return null;
}

/** Why steps `a` and `b` may not swap places, or null when their order does not matter. */
export function moveConflict(a: Step, b: Step, names: Names): string | null {
  const [x, y] = [effects(a, names), effects(b, names)];
  for (const u of x.uses) {
    for (const v of y.uses) {
      const why = conflict(u, v);
      if (why) return why;
    }
  }
  const inert = (e: Effects) =>
    e.uses.length === 0 && !e.stops && !e.fails && !e.opaque && !e.clock;
  const closed = (e: Effects) => inert(e) && !e.reads;
  if ((x.opaque && !closed(y)) || (y.opaque && !closed(x))) {
    return 'code or a call the canvas cannot follow, which may do anything';
  }
  if ((x.stops && !inert(y)) || (y.stops && !inert(x))) {
    return 'a step that may stop the run or the item (a guard, a return, ctx.skip or ctx.fail): it decides whether the other runs';
  }
  const logs = (e: Effects) => e.uses.some((u) => u.kind === 'log');
  if ((x.fails && (y.fails || logs(y))) || (y.fails && (x.fails || logs(x)))) {
    return 'a step that may fail (such as inn.require or ctx.fmt.date) and one that may fail or log: their order decides what a failed run reports';
  }
  return null;
}

/** The order-bound calls the canvas marks on a step, including those of the steps inside it. */
export function orderUses(s: Step, ctx: string): OrderUse[] {
  const n: Names = { inn: '', ctx, kinds: new Map(), docs: new Map() };
  return effects(s, n).uses.filter((u) => u.kind !== 'log' && u.kind !== 'doc');
}

/** A short name for what a step does that is order-bound (`counter orders-msgref`), or null. */
export function orderLabel(s: Step, ctx: string): string | null {
  const uses = orderUses(s, ctx);
  if (uses.length === 0) return null;
  const names = uses.map((u) =>
    u.kind === 'counter'
      ? `counter ${u.key ?? '(any)'}`
      : u.kind === 'state'
        ? `state ${u.key === null ? '(any)' : (JSON.parse(u.key) as string[]).join(' ')}`
        : u.kind,
  );
  return [...new Set(names)].join(', ');
}
