// The visual canvas's data (WP-833, WP-834, REQ-WEB-015), from the WP-710 spike's `src/flow.ts`:
// a mapping graph (WP-830) as read, context, function, variable, loop, guard, action, return,
// code and target nodes, each numbered with the step it belongs to, edges meaning "feeds", and a
// layout computed by kind (nothing is stored). Partly representable constructs show as nodes in
// their common form and as read-only code nodes otherwise (the spike's coverage table); a code
// node knows its line, for "Edit in code". Order-bound calls (counters, state, setBusinessRef,
// emit) are marked. Edits go through the graph library's operations, never through text.
// WP-924b: each node has a key (`nodeKey`), and a node whose key has a stored position in the
// script's layout block (`graph.positions`, WP-924) is placed there instead of by kind.
// Pure data; components/mappings/mapping-canvas.tsx only renders it.

import type { StructureNode } from '@spur/grammar';
import {
  canMoveStep,
  canRemoveStep,
  type EditFailure,
  type EditResult,
  type Expr,
  type FieldAddress,
  isEditFailure,
  type KeyedNode,
  listSteps,
  type MappingGraph,
  movesOff,
  type NodeIdentity,
  nodeKeys,
  orderLabel,
  printStep,
  READ_METHODS,
  readField,
  type Step,
  type StepPath,
  subExprs,
  WRITE_METHODS,
} from '@spur/mapping-graph';
import { z } from 'zod';
import type { WriteRequest } from './canvas-write';
import type { SideGrammar, StudioGrammars } from './docs';
import { allHandles, type HandleData, plainSteps } from './handles';

export type CanvasKind =
  | 'read'
  | 'context'
  | 'function'
  | 'variable'
  | 'loop'
  | 'guard'
  | 'action'
  | 'return'
  | 'code'
  | 'target';

export interface CanvasNode {
  /** Deterministic: kind, step path and place within the step. */
  id: string;
  /**
   * The node's key in the layout block (WP-924 `nodeKey`): from its kind and identity, never its
   * step, so it survives step moves and edits of other steps (WP-924b deliverable 1).
   */
  key: string;
  kind: CanvasKind;
  /** `BGM · 1004`, `po`, `for each SG25`, `header · orderNumber`. */
  label: string;
  /** The number of the step the node belongs to, 1-based in printed order. */
  step: number;
  at: StepPath;
  /** The body the node's step is in: `[]` for `map`'s body, else its loop's step path. */
  scope: StepPath;
  /** The innermost enclosing loop's label. */
  loop?: string;
  /** For a read, the absolute input path and field; for a target, the output path and field. */
  address?: { path: string; field?: string };
  /** What the node does that depends on its step order (`counter orders-msgref`), if anything. */
  order?: string;
  /** A code node's first lines and the line of its step in the printed script. */
  code?: { lines: string[]; line: number };
  /** Its stored position (WP-924b), else the position computed by kind. */
  position: { x: number; y: number };
}

export interface CanvasEdge {
  id: string;
  source: string;
  target: string;
  /** The value a palette function dropped on the edge wraps (WP-923), when it is one. */
  wrap?: EdgeWrap;
}

/**
 * The input of a mapping line or a variable an edge stands for (WP-923): in the step at `at`, the
 * value of output field `field` (a variable's value without it), down `source` (`subExprs`
 * indexes) to the input; `target` names the field or variable as the canvas labels it.
 */
export interface EdgeWrap {
  at: StepPath;
  field?: string;
  source: number[];
  target: string;
}

/** One row of the step list: what the canvas offers for that step (AC4). */
export interface CanvasStep {
  at: StepPath;
  number: number;
  /** 0 in `map`'s body, 1 inside a loop, and so on. */
  depth: number;
  /** The step's first printed line, with ` …` when it has more. */
  text: string;
  up: boolean;
  down: boolean;
  remove: boolean;
  /** What the step does that depends on its order, if anything (deliverable 3). */
  order?: string;
  /** For a code step, its line in the printed script ("Edit in code"). */
  codeLine?: number;
}

export interface Canvas {
  nodes: CanvasNode[];
  edges: CanvasEdge[];
  steps: CanvasStep[];
  /**
   * Why no step may move: the script has code, a call the canvas cannot follow or a name bound
   * again (the spec owner's rule, WP-834); the step list shows it and its move buttons stay off.
   */
  movesOff?: string;
}

/** The fixed node size the layout assumes, so React Flow needs no measuring before it shows. */
export const NODE_WIDTH = 240;
export const NODE_HEIGHT = 56;
const COLUMN_GAP = 280;
const ROW_GAP = 72;
/** The spike's columns: sources, functions, steps, output fields. */
const COLUMN: Record<CanvasKind, number> = {
  read: 0,
  context: 0,
  function: 1,
  variable: 2,
  loop: 2,
  guard: 2,
  action: 2,
  return: 2,
  code: 2,
  target: 3,
};
/** How many lines of its source a code node shows. */
const CODE_LINES = 3;

/** A node that feeds a value, and its path from that value (`subExprs` indexes). */
interface Feed {
  id: string;
  path: number[];
}

/** What a name stands for: its node, the input path it selects and the output path it holds. */
interface Binding {
  node: string;
  input: string | null;
  output: string | null;
}

const join = (base: string, path: string) => (base === '' ? path : `${base}/${path}`);
const literal = (e: Expr | undefined): string | undefined =>
  e?.kind === 'lit' && typeof e.value === 'string' ? e.value : undefined;

const firstLine = (s: Step): string => {
  const [first, ...rest] = printStep(s).split('\n');
  return rest.length === 0 ? (first ?? '') : `${first} …`;
};
const lineCount = (s: Step) => printStep(s).split('\n').length;

/**
 * The line of each step's statement in `printMapping(graph)`, by step path: the printer writes the
 * preamble, four lines of module head, then each step's note and statement in order.
 */
export function stepLines(graph: MappingGraph): Map<string, number> {
  const lines = new Map<string, number>();
  const walk = (body: readonly Step[], at: readonly number[], first: number) => {
    let line = first;
    body.forEach((s, i) => {
      const statement = line + (s.note === undefined ? 0 : s.note.split('\n').length);
      lines.set([...at, i].join('.'), statement);
      if (s.kind === 'loop') {
        const head = lineCount({ kind: 'loop', item: s.item, over: s.over, body: [] }) - 1;
        walk(s.body, [...at, i], statement + head);
      }
      line += lineCount(s);
    });
  };
  walk(graph.body, [], graph.preamble.split('\n').length + 4);
  return lines;
}

/** The canvas for a graph: nodes in step order, edges and the step list. */
export function graphToCanvas(graph: MappingGraph): Canvas {
  const nodes: Array<Omit<CanvasNode, 'key'>> = [];
  /** What each node stands for, for its key (WP-924b), in the order of `nodes`. */
  const keyed: KeyedNode[] = [];
  const edges: CanvasEdge[] = [];
  const rows = [0, 0, 0, 0];
  const [inn, ctx] = graph.params;
  const listed = listSteps(graph);
  const numbers = new Map(listed.map((s) => [s.at.join('.'), s.number]));

  let current: { at: StepPath; scope: StepPath; loop?: string; count: number; step?: Step } = {
    at: [],
    scope: [],
    count: 0,
  };
  /**
   * The variable, output field or statement the values drawn now feed: a value node's key counts
   * it (`within`), so the same read in two steps gets two keys.
   */
  let owner: NodeIdentity | undefined;
  const VALUE_KINDS = new Set<CanvasKind>(['read', 'context', 'function', 'code']);

  const node = (
    kind: CanvasKind,
    label: string,
    address?: CanvasNode['address'],
    extra: Pick<CanvasNode, 'order' | 'code'> = {},
    identity?: NodeIdentity,
  ): string => {
    const id = `${kind}-${current.at.join('.')}-${current.count++}`;
    const self: NodeIdentity =
      identity ?? (address ? { address } : current.step ? { step: current.step } : { name: label });
    keyed.push({
      kind,
      identity: self,
      ...(VALUE_KINDS.has(kind) && owner !== undefined ? { within: owner } : {}),
    });
    const column = COLUMN[kind];
    const row = rows[column] ?? 0;
    rows[column] = row + 1;
    nodes.push({
      id,
      kind,
      label,
      step: numbers.get(current.at.join('.')) ?? 0,
      at: current.at,
      scope: current.scope,
      ...(current.loop === undefined ? {} : { loop: current.loop }),
      ...(address === undefined ? {} : { address }),
      ...extra,
      position: { x: column * COLUMN_GAP, y: row * ROW_GAP },
    });
    return id;
  };
  const lines = stepLines(graph);
  /** A read-only code node for verbatim text, at its step's line. */
  const code = (text: string, identity?: NodeIdentity): string => {
    const order = orderLabel({ kind: 'code', text }, ctx);
    const shown = text.split('\n');
    return node(
      'code',
      shown[0] ?? '',
      undefined,
      {
        code: { lines: shown.slice(0, CODE_LINES), line: lines.get(current.at.join('.')) ?? 1 },
        ...(order ? { order } : {}),
      },
      identity,
    );
  };
  /** A function or action node for a call, marked when the call is order-bound. */
  const callNode = (kind: 'function' | 'action', label: string, e: Expr): string => {
    const order = orderLabel({ kind: 'effect', expr: e }, ctx);
    return node(kind, label, undefined, order ? { order } : {}, { expr: e });
  };
  /** `fmt.date` for `ctx.fmt.date(…)`, `helper` for `helper(…)`, `.push` for `x.push(…)`. */
  const callLabel = (e: Extract<Expr, { kind: 'call' }>): string => {
    if (e.target === null) return e.method;
    if (e.target.kind === 'ref' && e.target.path[0] === ctx) {
      return [...e.target.path.slice(1), e.method].join('.');
    }
    return e.target.kind === 'ref' ? `${e.target.path.join('.')}.${e.method}` : `.${e.method}`;
  };
  /** The field or variable whose value the edges being drawn feed (WP-923), if any. */
  let feeding: Omit<EdgeWrap, 'source'> | null = null;
  const edge = (source: string, target: string, path?: number[]) => {
    const wrap = feeding && path ? { wrap: { ...feeding, source: path } } : {};
    edges.push({ id: `e-${source}-${target}-${edges.length}`, source, target, ...wrap });
  };

  const inputOf = (e: Expr, env: Map<string, Binding>): string | null => {
    if (e.kind === 'ref' && e.path.length === 1) {
      const name = e.path[0] as string;
      return name === inn ? '' : (env.get(name)?.input ?? null);
    }
    if (e.kind === 'call' && e.target && (e.method === 'one' || e.method === 'all')) {
      const base = inputOf(e.target, env);
      const arg = literal(e.args[0]);
      if (base !== null && arg !== undefined) return join(base, arg);
    }
    return null;
  };

  const outputOf = (e: Expr, env: Map<string, Binding>): string | null => {
    if (e.kind === 'ref' && e.path.length === 1)
      return env.get(e.path[0] as string)?.output ?? null;
    if (e.kind === 'call' && e.target && WRITE_METHODS.has(e.method)) {
      const base = outputOf(e.target, env);
      const arg = literal(e.args[0]);
      if (base !== null && arg !== undefined) return join(base, arg);
    }
    const isCtx = e.kind === 'call' && e.target?.kind === 'ref' && e.target.path[0] === ctx;
    if (isCtx && e.method === 'newDoc') return '';
    return null;
  };

  /** The read, variable and loop nodes that feed a value; reads get a node each. */
  const sources = (e: Expr, env: Map<string, Binding>): string[] =>
    feeds(e, env, []).map((f) => f.id);
  /** `sources`, each with its path (`subExprs` indexes) from the value given. */
  const feeds = (e: Expr, env: Map<string, Binding>, trail: number[]): Feed[] =>
    feedIds(e, env, trail).map((id) => (typeof id === 'string' ? { id, path: trail } : id));
  const feedIds = (e: Expr, env: Map<string, Binding>, trail: number[]): Array<string | Feed> => {
    if (e.kind === 'code') return [code(e.text, { expr: e })];
    if (e.kind === 'ref') {
      const [name, prop] = e.path as [string, string | undefined];
      const bound = env.get(name);
      // `sg.rec`: the record id of a selected input node (DocNode.rec).
      if (prop === 'rec' && e.path.length === 2 && bound?.input != null) {
        return [node('read', `${bound.input} · rec`, undefined, {}, { expr: e })];
      }
      if (e.path.length === 1) return bound ? [bound.node] : [];
      // Context values: `ctx.partners.from.code`, `inn.editype`, `inn.messageType`.
      if (name === ctx)
        return [node('context', e.path.slice(1).join('.'), undefined, {}, { expr: e })];
      if (name === inn && e.path.length === 2) {
        return [node('context', prop as string, undefined, {}, { expr: e })];
      }
      return bound ? [bound.node] : [];
    }
    if (e.kind === 'call' && e.target && READ_METHODS.has(e.method)) {
      const base = inputOf(e.target, env);
      if (base !== null) {
        const [first, second] = e.args.map((a) => literal(a) ?? '…');
        // get(field) reads the node itself; value/require/decimal(path, field) a field below
        // it; one/all/count(path) select nodes.
        const path = e.method === 'get' ? base : join(base, first ?? '…');
        const field = e.method === 'get' ? first : second;
        const label = field === undefined ? path : `${path} · ${field}`;
        // A path or field computed at run time has no address, so it cannot be dragged.
        const known = !label.includes('…');
        const address = field === undefined ? { path } : { path, field };
        return [
          node('read', label, known ? address : undefined, {}, known ? { address } : { expr: e }),
        ];
      }
    }
    if (e.kind === 'call') {
      const isCtx = e.target?.kind === 'ref' && e.target.path[0] === ctx;
      if (isCtx && e.target?.kind === 'ref' && e.target.path.length === 1) {
        if (e.method === 'now') return [node('context', 'now', undefined, {}, { expr: e })];
        if (e.method === 'newDoc') return [];
      }
      // A call is a function node fed by its arguments (and its receiver, unless that is ctx).
      const id = callNode('function', callLabel(e), e);
      const fed = subExprs(e).flatMap((x, i) =>
        isCtx && i === 0 ? [] : feeds(x, env, [...trail, i]),
      );
      for (const src of fed) edge(src.id, id, src.path);
      return [id];
    }
    return subExprs(e).flatMap((x, i) => feeds(x, env, [...trail, i]));
  };

  /**
   * One target node per (dotted) field of a write, fed by its value. A write whose output path is
   * not known (`null`) shows as `?` and accepts no drop.
   */
  const fields = (path: string | null, obj: Expr, env: Map<string, Binding>, prefix = '') => {
    const target = (field: string | undefined, from: Feed[]) => {
      const label = `${path ?? '?'} · ${field ?? '*'}`;
      const address = path === null ? undefined : field === undefined ? { path } : { path, field };
      const id = node('target', label, address, {}, address ? { address } : { name: label });
      for (const s of from) edge(s.id, id, s.path);
      feeding = null;
    };
    if (obj.kind !== 'object') {
      owner = { address: { path: path ?? '?' } };
      return target(undefined, feeds(obj, env, []));
    }
    for (const f of obj.fields) {
      const name = prefix ? `${prefix}.${f.key}` : f.key;
      if (f.value.kind === 'object') fields(path, f.value, env, name);
      else {
        owner = { address: { path: path ?? '?', field: name } };
        feeding =
          path === null ? null : { at: current.at, field: name, target: `${path} · ${name}` };
        target(name, feeds(f.value, env, []));
      }
    }
  };

  const write = (call: Extract<Expr, { kind: 'call' }>, env: Map<string, Binding>) => {
    const obj = call.args[1];
    if (obj) fields(outputOf(call, env), obj, env);
  };

  /** A statement-level expression: a write, an action node, or a code node. */
  const effect = (e: Expr, env: Map<string, Binding>) => {
    if (e.kind === 'code') {
      code(e.text);
      return;
    }
    if (e.kind !== 'call') {
      sources(e, env);
      return;
    }
    const receiver =
      e.target?.kind === 'ref' && e.target.path.length === 1
        ? env.get(e.target.path[0] as string)
        : undefined;
    if (e.method === 'set' && receiver && receiver.output !== null && receiver.output !== '') {
      // DocNode.set(field, value) on an output record: a target field. It takes no drop: the
      // library joins only path writes (WP-833).
      const label = `${receiver.output} · ${literal(e.args[0]) ?? '…'}`;
      owner = { name: label };
      const id = node('target', label, undefined, {}, { name: label });
      for (const src of e.args[1] ? sources(e.args[1], env) : []) edge(src, id);
      return;
    }
    if (e.method === 'set' && receiver?.input != null) {
      // DocNode.set on an input node mutates the input: code (the coverage table).
      code(printStep({ kind: 'effect', expr: e }));
      return;
    }
    const isCtx = e.target?.kind === 'ref' && e.target.path[0] === ctx;
    if (WRITE_METHODS.has(e.method) && !isCtx) {
      write(e, env);
      return;
    }
    const id = callNode('action', callLabel(e), e);
    owner = { expr: e };
    const fed = isCtx ? e.args : subExprs(e);
    for (const src of fed.flatMap((x) => sources(x, env))) edge(src, id);
  };

  const walk = (
    body: readonly Step[],
    env: Map<string, Binding>,
    scope: StepPath,
    loop?: string,
  ) => {
    body.forEach((s, i) => {
      current = {
        at: [...scope, i],
        scope,
        count: 0,
        step: s,
        ...(loop === undefined ? {} : { loop }),
      };
      owner = { step: s };
      switch (s.kind) {
        case 'bind': {
          const binding = { input: inputOf(s.value, env), output: outputOf(s.value, env) };
          owner = { name: s.name };
          const id = node('variable', s.name, undefined, {}, { name: s.name });
          if (s.value.kind === 'call' && WRITE_METHODS.has(s.value.method)) write(s.value, env);
          else {
            feeding = { at: current.at, target: s.name };
            for (const src of feeds(s.value, env, [])) edge(src.id, id, src.path);
            feeding = null;
          }
          env.set(s.name, { node: id, ...binding });
          break;
        }
        case 'loop': {
          const input = inputOf(s.over, env);
          const label = `for each ${input ?? '…'}`;
          const id = node('loop', label, undefined, {}, { name: s.item });
          const inner = new Map(env);
          inner.set(s.item, { node: id, input, output: null });
          walk(s.body, inner, current.at, label);
          break;
        }
        case 'guard': {
          // `if (cond) return ctx.skip(…)`, `ctx.fail(code, …)`, `continue` or `return`.
          const stop = s.stop.kind === 'return' ? s.stop.value : null;
          const isStop = stop?.kind === 'call' && stop.target?.kind === 'ref';
          const code = isStop && stop.method === 'fail' ? literal(stop.args[0]) : undefined;
          const label =
            s.stop.kind === 'continue'
              ? 'skip item'
              : isStop && stop.method === 'skip'
                ? 'skip'
                : isStop && stop.method === 'fail'
                  ? `fail ${code ?? '…'}`
                  : s.stop.kind === 'code'
                    ? 'stop'
                    : 'return';
          const id = node('guard', label);
          const inputs = [s.when, ...(stop?.kind === 'call' ? stop.args : stop ? [stop] : [])];
          for (const src of inputs.flatMap((x) => sources(x, env))) edge(src, id);
          break;
        }
        case 'effect':
          effect(s.expr, env);
          break;
        case 'return': {
          // `return out`, `return [a, b]` and `return` are return nodes; computed returns are code.
          const v = s.value;
          const plain =
            v === null ||
            v.kind === 'ref' ||
            (v.kind === 'array' && v.items.every((x) => x.kind === 'ref'));
          if (!plain) {
            code(printStep(s));
            break;
          }
          const id = node('return', firstLine(s).replace(/;$/, ''));
          for (const src of v ? sources(v, env) : []) edge(src, id);
          break;
        }
        case 'continue':
          node('return', 'continue');
          break;
        case 'code':
          code(s.text);
          break;
      }
    });
  };
  walk(graph.body, new Map(), []);

  // WP-924b: keys in step order (Q-1211), and stored positions over the computed ones.
  const keys = nodeKeys(keyed);
  const stored = graph.positions ?? {};
  const placed: CanvasNode[] = nodes.map((n, i) => {
    const key = keys[i] as string;
    const at = Object.hasOwn(stored, key) ? stored[key] : undefined;
    return { ...n, key, ...(at ? { position: { x: at.x, y: at.y } } : {}) };
  });

  const steps = listed.map(({ at, number, step }): CanvasStep => {
    const i = at.at(-1) as number;
    const order = step.kind === 'loop' ? null : orderLabel(step, ctx);
    return {
      at,
      number,
      depth: at.length - 1,
      text: firstLine(step),
      up: canMoveStep(graph, at, i - 1),
      down: canMoveStep(graph, at, i + 1),
      remove: canRemoveStep(graph, at),
      ...(order ? { order } : {}),
      ...(step.kind === 'code' ? { codeLine: lines.get(at.join('.')) ?? 1 } : {}),
    };
  });
  const off = movesOff(graph);
  return { nodes: placed, edges, steps, ...(off ? { movesOff: off } : {}) };
}

const fail = (reason: string): EditResult => ({ kind: 'failure', reason });
const failure = (reason: string): EditFailure => ({ kind: 'failure', reason });

/**
 * A write of an input field to an output field in `scope`, read relative to its loop (AC3). With
 * `write`, the field joins the write of that step; without it (the keyboard form), a scope with
 * more than one write of the record is refused, since the form cannot tell them apart. WP-922:
 * this builds the request; `planWrite` (canvas-write.ts) writes it or asks first.
 */
export function fieldRequest(
  graph: MappingGraph,
  scope: StepPath,
  from: FieldAddress,
  to: FieldAddress,
  write?: StepPath,
  repeat?: string,
): WriteRequest | EditFailure {
  const value = readField(graph, scope, from);
  if (isEditFailure(value)) return value;
  return {
    scope,
    to: { path: to.path, field: to.field },
    value,
    ...(write === undefined ? {} : { write }),
    ...(repeat === undefined ? {} : { repeat }),
  };
}

/**
 * The repeating output group a new write in a loop adds once per item (WP-836, Q-1111): the first
 * group above the record on `path` that may occur more than once, `lines` for `lines/line` in the
 * section 10 JSON grammar. Undefined when only the record itself repeats, or without a grammar.
 */
export function repeatingGroup(g: SideGrammar | undefined, path: string): string | undefined {
  const steps = plainSteps(path);
  let level: readonly StructureNode[] = g?.resolved.grammar.structure ?? [];
  for (let i = 0; i < steps.length - 1; i++) {
    const node = level.find((n) => (n.group ?? n.record) === steps[i]);
    if (!node) return undefined;
    if ((node.max ?? 1) > 1) return steps.slice(0, i + 1).join('/');
    level = node.children ?? [];
  }
  return undefined;
}

/** A qualifier filter as the keyboard form takes it: `C186.6063=21`. */
const FILTER = z.string().regex(/^[A-Za-z0-9_.]+=[A-Za-z0-9_.-]+$/);

/**
 * `path` with a qualifier filter on its last step, `SG25/QTY[C186.6063=21]`, so the form can
 * read the one QTY of a line that has several (WP-836 AC1). A filter the path syntax would not
 * read as one is refused.
 */
export function withFilter(path: string, filter: string): string | EditResult {
  if (!FILTER.safeParse(filter).success) {
    return fail(`"${filter}" is not a filter such as C186.6063=21`);
  }
  return `${path}[${filter}]`;
}

/** The input nodes a loop can go over: every group and record of the input grammar. */
export function loopOptions(
  canvas: Canvas,
  grammars: StudioGrammars = {},
): Array<{ key: string; label: string }> {
  const out = new Map<string, { key: string; label: string }>();
  for (const n of canvas.nodes) {
    if (n.kind === 'read' && n.address)
      out.set(n.address.path, { key: n.address.path, label: n.address.path });
  }
  const g = grammars.from;
  if (g) {
    for (const h of allHandles(g, 'from')) {
      if (h.kind !== 'field') out.set(h.path, { key: h.path, label: h.path });
    }
  }
  return [...out.values()];
}

/**
 * A write of an input field to a target node's output field: dropping a grammar pane field or
 * connecting a read handle (AC2). The field joins the write of the node's own step, never another
 * write of the same record (review round 3: DTM+137 and DTM+2 in one scope); inside a loop the
 * value is read relative to the loop item (AC3).
 */
export function dropRequest(
  graph: MappingGraph,
  target: CanvasNode,
  from: FieldAddress,
): WriteRequest | EditFailure {
  if (target.kind !== 'target' || target.address?.field === undefined) {
    return failure('Drop the field on an output field');
  }
  const to = { path: target.address.path, field: target.address.field };
  return fieldRequest(graph, target.scope, from, to, target.at);
}

const readAddress = (n: CanvasNode | undefined): FieldAddress | null =>
  n?.kind === 'read' && n.address?.field !== undefined
    ? { path: n.address.path, field: n.address.field }
    : null;

/** Whether a read handle may connect to a target handle: a field onto an output field. */
export function canConnect(canvas: Canvas, source: string, target: string): boolean {
  const to = canvas.nodes.find((n) => n.id === target);
  return (
    readAddress(canvas.nodes.find((n) => n.id === source)) !== null &&
    to?.kind === 'target' &&
    to.address?.field !== undefined
  );
}

/** The write a connection from a read handle to a target handle makes. */
export function connectRequest(
  graph: MappingGraph,
  canvas: Canvas,
  source: string,
  target: string,
): WriteRequest | EditFailure {
  const from = readAddress(canvas.nodes.find((n) => n.id === source));
  const to = canvas.nodes.find((n) => n.id === target);
  if (!from || !to) return failure('Connect an input field to an output field');
  return dropRequest(graph, to, from);
}

const HANDLE_DATA = z.object({
  side: z.enum(['from', 'to']),
  path: z.string(),
  field: z.string().optional(),
});

/** The data a grammar pane handle carries (WP-832 `HANDLE_MIME`), or null when it is not one. */
export function parseHandleData(raw: string): HandleData | null {
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    return null;
  }
  const parsed = HANDLE_DATA.safeParse(json);
  if (!parsed.success) return null;
  const { side, path, field } = parsed.data;
  return field === undefined ? { side, path } : { side, path, field };
}

export interface FieldOption extends FieldAddress {
  key: string;
  label: string;
}

/**
 * The input and output fields the keyboard form offers (REQ-WEB-007): the fields on the canvas,
 * then every field of the side's grammar when it is loaded.
 */
export function fieldOptions(
  canvas: Canvas,
  grammars: StudioGrammars = {},
): { inputs: FieldOption[]; outputs: FieldOption[] } {
  const collect = (kind: CanvasKind, side: 'from' | 'to') => {
    const out = new Map<string, FieldOption>();
    const add = (path: string, field: string) => {
      const label = `${path} · ${field}`;
      if (!out.has(label)) out.set(label, { key: label, label, path, field });
    };
    for (const n of canvas.nodes) {
      if (n.kind === kind && n.address?.field !== undefined) add(n.address.path, n.address.field);
    }
    const g = grammars[side];
    if (g) {
      for (const h of allHandles(g, side)) if (h.field !== undefined) add(h.path, h.field);
    }
    return [...out.values()];
  };
  return { inputs: collect('read', 'from'), outputs: collect('target', 'to') };
}

/** The scopes a new write can go in: `map`'s body and every loop. */
export function scopeOptions(
  canvas: Canvas,
): Array<{ key: string; scope: StepPath; label: string }> {
  return [
    { key: '', scope: [], label: 'Top level' },
    ...canvas.nodes
      .filter((n) => n.kind === 'loop')
      .map((n) => ({ key: n.at.join('.'), scope: n.at, label: `Step ${n.step}: ${n.label}` })),
  ];
}

/** Where a write to an output field chosen in the output grammar pane goes (WP-854). */
export type PaneTarget =
  | { kind: 'node'; node: CanvasNode }
  | { kind: 'write'; scope: StepPath; write: StepPath }
  | { kind: 'top' }
  | { kind: 'ambiguous'; why: string };

/**
 * The step a drop or M onto an output pane field joins: the field's own node at top level, else its
 * only node (inside a loop); for a field no step sets yet, the one loop write of its record when
 * the record is written only there; else a new top-level write. A field or record set in more than
 * one loop step is ambiguous: the pane cannot tell which to join, so the canvas node must be used.
 */
export function paneTarget(canvas: Canvas, to: FieldAddress): PaneTarget {
  const record = canvas.nodes.filter((n) => n.kind === 'target' && n.address?.path === to.path);
  const exact = record.filter((n) => n.address?.field === to.field);
  const top = exact.find((n) => n.scope.length === 0);
  if (top) return { kind: 'node', node: top };
  const [only, ...more] = exact;
  if (only && more.length === 0) return { kind: 'node', node: only };
  const label = `${to.path} · ${to.field}`;
  if (only) {
    return {
      kind: 'ambiguous',
      why: `${label} is set in more than one step: drop on its node on the canvas`,
    };
  }
  if (record.length === 0 || record.some((n) => n.scope.length === 0)) return { kind: 'top' };
  const writes = new Map(record.map((n) => [n.at.join('.'), n]));
  if (writes.size > 1) {
    return {
      kind: 'ambiguous',
      why: `${to.path} is written in more than one step: choose where in the "Add a mapping line" form`,
    };
  }
  const [write] = writes.values();
  if (!write) return { kind: 'top' };
  return { kind: 'write', scope: write.scope, write: write.at };
}

/** The write request of a pane drop or M onto `to` (WP-854), or why the pane cannot choose. */
export function paneRequest(
  graph: MappingGraph,
  canvas: Canvas,
  from: FieldAddress,
  to: FieldAddress,
): WriteRequest | EditFailure {
  const target = paneTarget(canvas, to);
  switch (target.kind) {
    case 'node':
      return dropRequest(graph, target.node, from);
    case 'write':
      return fieldRequest(graph, target.scope, from, to, target.write);
    case 'top':
      return fieldRequest(graph, [], from, to);
    case 'ambiguous':
      return failure(target.why);
  }
}
