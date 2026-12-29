// The visual canvas's data (WP-833, REQ-WEB-015), from the WP-710 spike's `src/flow.ts`: a
// mapping graph (WP-830) as read, variable, loop and target nodes, each numbered with the step it
// belongs to, edges meaning "feeds", and a layout computed by kind (nothing is stored). Function,
// guard and code nodes are part 2 (WP-834); until then an edge runs from a read straight to the
// field its value feeds. Edits go through the graph library's operations, never through text.
// Pure data; components/mappings/mapping-canvas.tsx only renders it.
import {
  addWrite,
  canMoveStep,
  canRemoveStep,
  type EditResult,
  type Expr,
  type FieldAddress,
  isEditFailure,
  listSteps,
  type MappingGraph,
  printStep,
  READ_METHODS,
  readField,
  type Step,
  type StepPath,
  subExprs,
  WRITE_METHODS,
} from '@spur/mapping-graph';
import { z } from 'zod';
import type { StudioGrammars } from './docs';
import { allHandles, type HandleData } from './handles';

export type CanvasKind = 'read' | 'variable' | 'loop' | 'target';

export interface CanvasNode {
  /** Deterministic: kind, step path and place within the step. */
  id: string;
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
  position: { x: number; y: number };
}

export interface CanvasEdge {
  id: string;
  source: string;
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
}

export interface Canvas {
  nodes: CanvasNode[];
  edges: CanvasEdge[];
  steps: CanvasStep[];
}

/** The fixed node size the layout assumes, so React Flow needs no measuring before it shows. */
export const NODE_WIDTH = 240;
export const NODE_HEIGHT = 56;
const COLUMN_GAP = 280;
const ROW_GAP = 72;
/** The spike's columns; column 1 is kept for part 2's function nodes. */
const COLUMN: Record<CanvasKind, number> = { read: 0, variable: 2, loop: 2, target: 3 };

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

/** The canvas for a graph: nodes in step order, edges and the step list. */
export function graphToCanvas(graph: MappingGraph): Canvas {
  const nodes: CanvasNode[] = [];
  const edges: CanvasEdge[] = [];
  const rows = [0, 0, 0, 0];
  const [inn, ctx] = graph.params;
  const listed = listSteps(graph);
  const numbers = new Map(listed.map((s) => [s.at.join('.'), s.number]));

  let current: { at: StepPath; scope: StepPath; loop?: string; count: number } = {
    at: [],
    scope: [],
    count: 0,
  };

  const node = (kind: CanvasKind, label: string, address?: CanvasNode['address']): string => {
    const id = `${kind}-${current.at.join('.')}-${current.count++}`;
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
      position: { x: column * COLUMN_GAP, y: row * ROW_GAP },
    });
    return id;
  };
  const edge = (source: string, target: string) => {
    edges.push({ id: `e-${source}-${target}-${edges.length}`, source, target });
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
  const sources = (e: Expr, env: Map<string, Binding>): string[] => {
    if (e.kind === 'ref') {
      const bound = e.path.length === 1 ? env.get(e.path[0] as string) : undefined;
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
        return [node('read', label, known ? address : undefined)];
      }
    }
    return subExprs(e).flatMap((x) => sources(x, env));
  };

  /**
   * One target node per (dotted) field of a write, fed by its value. A write whose output path is
   * not known (`null`) shows as `?` and accepts no drop.
   */
  const fields = (path: string | null, obj: Expr, env: Map<string, Binding>, prefix = '') => {
    const target = (field: string | undefined, from: string[]) => {
      const label = `${path ?? '?'} · ${field ?? '*'}`;
      const address = path === null ? undefined : field === undefined ? { path } : { path, field };
      const id = node('target', label, address);
      for (const s of from) edge(s, id);
    };
    if (obj.kind !== 'object') return target(undefined, sources(obj, env));
    for (const f of obj.fields) {
      const name = prefix ? `${prefix}.${f.key}` : f.key;
      if (f.value.kind === 'object') fields(path, f.value, env, name);
      else target(name, sources(f.value, env));
    }
  };

  const write = (call: Extract<Expr, { kind: 'call' }>, env: Map<string, Binding>) => {
    const obj = call.args[1];
    if (obj) fields(outputOf(call, env), obj, env);
  };

  const walk = (
    body: readonly Step[],
    env: Map<string, Binding>,
    scope: StepPath,
    loop?: string,
  ) => {
    body.forEach((s, i) => {
      current = { at: [...scope, i], scope, count: 0, ...(loop === undefined ? {} : { loop }) };
      switch (s.kind) {
        case 'bind': {
          const binding = { input: inputOf(s.value, env), output: outputOf(s.value, env) };
          const id = node('variable', s.name);
          if (s.value.kind === 'call' && WRITE_METHODS.has(s.value.method)) write(s.value, env);
          else for (const src of sources(s.value, env)) edge(src, id);
          env.set(s.name, { node: id, ...binding });
          break;
        }
        case 'loop': {
          const input = inputOf(s.over, env);
          const label = `for each ${input ?? '…'}`;
          const id = node('loop', label);
          const inner = new Map(env);
          inner.set(s.item, { node: id, input, output: null });
          walk(s.body, inner, current.at, label);
          break;
        }
        case 'guard':
          sources(s.when, env);
          if (s.stop.kind === 'return' && s.stop.value) sources(s.stop.value, env);
          break;
        case 'effect':
          if (s.expr.kind === 'call' && WRITE_METHODS.has(s.expr.method)) write(s.expr, env);
          else sources(s.expr, env);
          break;
        case 'return':
          if (s.value) sources(s.value, env);
          break;
        default:
          break;
      }
    });
  };
  walk(graph.body, new Map(), []);

  const steps = listed.map(({ at, number, step }): CanvasStep => {
    const i = at.at(-1) as number;
    return {
      at,
      number,
      depth: at.length - 1,
      text: firstLine(step),
      up: canMoveStep(graph, at, i - 1),
      down: canMoveStep(graph, at, i + 1),
      remove: canRemoveStep(graph, at),
    };
  });
  return { nodes, edges, steps };
}

const fail = (reason: string): EditResult => ({ kind: 'failure', reason });

/**
 * A write of an input field to an output field in `scope`, read relative to its loop (AC3). With
 * `write`, the field joins the write of that step; without it (the keyboard form), a scope with
 * more than one write of the record is refused, since the form cannot tell them apart.
 */
export function writeField(
  graph: MappingGraph,
  scope: StepPath,
  from: FieldAddress,
  to: FieldAddress,
  write?: StepPath,
): EditResult {
  const value = readField(graph, scope, from);
  if (isEditFailure(value)) return value;
  const edit = { scope, to: { path: to.path, field: to.field }, value };
  return addWrite(graph, write === undefined ? edit : { ...edit, write });
}

/**
 * A write of an input field to a target node's output field: dropping a grammar pane field or
 * connecting a read handle (AC2). The field joins the write of the node's own step, never another
 * write of the same record (review round 3: DTM+137 and DTM+2 in one scope); inside a loop the
 * value is read relative to the loop item (AC3).
 */
export function dropWrite(graph: MappingGraph, target: CanvasNode, from: FieldAddress): EditResult {
  if (target.kind !== 'target' || target.address?.field === undefined) {
    return fail('Drop the field on an output field');
  }
  const to = { path: target.address.path, field: target.address.field };
  return writeField(graph, target.scope, from, to, target.at);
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
export function connectWrite(
  graph: MappingGraph,
  canvas: Canvas,
  source: string,
  target: string,
): EditResult {
  const from = readAddress(canvas.nodes.find((n) => n.id === source));
  const to = canvas.nodes.find((n) => n.id === target);
  if (!from || !to) return fail('Connect an input field to an output field');
  return dropWrite(graph, to, from);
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
