// The function palette of the visual canvas (WP-923, REQ-WEB-023): every function kind the graph
// library supports, dragged onto an edge (one input of a mapping line or a variable) or an output
// field (its whole value), or placed with "Insert…" and a click or Enter (WCAG 2.5.7). This module
// says which targets take which function and why not, builds the edit after the form is
// confirmed, and words the announcements. A function that takes an input wraps the target's value
// through the library's `wrapValue`; `ctx.counters.next` takes none, so it becomes an output
// field's value through a WriteRequest that `planWrite` (canvas-write.ts) writes or asks about
// (WP-922). Pure data; components/mappings/canvas-palette.tsx renders it.
import {
  buildValue,
  type EditFailure,
  type EditResult,
  type Expr,
  isEditFailure,
  type MappingGraph,
  orderLabel,
  type StepPath,
  type WrapSpec,
  wrapInput,
  wrappedValue,
  wrapValue,
} from '@spur/mapping-graph';
import type { Canvas, CanvasEdge, CanvasNode, EdgeWrap } from './canvas';
import { type PaletteKind, STEP_CHOICES } from './canvas-forms';
import { printExpr, type WriteRequest } from './canvas-write';

/** The palette's groups, in order, with the functions of each. */
export const PALETTE_GROUPS: ReadonlyArray<{ group: string; kinds: readonly PaletteKind[] }> = [
  { group: 'Format', kinds: ['fmt.date', 'fmt.decimal', 'fmt.pad'] },
  { group: 'Code lists', kinds: ['codes.lookup', 'codes.reverse', 'codes.require'] },
  { group: 'Counters and state', kinds: ['counters.next', 'state.get'] },
];

/** A function's label, as the "Add a step" form names it. */
export const paletteLabel = (kind: PaletteKind): string =>
  STEP_CHOICES.find((c) => c.id === kind)?.label ?? kind;

/** Whether a function takes an input: every one but `ctx.counters.next`. */
export const takesInput = (kind: PaletteKind): boolean => kind !== 'counters.next';

/** Where a function is dropped: an output field node, or an edge. */
export type PaletteTarget =
  { kind: 'field'; node: CanvasNode } | { kind: 'edge'; edge: CanvasEdge };

const isField = (n: CanvasNode | undefined): n is CanvasNode & { address: { field: string } } =>
  n?.kind === 'target' && n.address?.field !== undefined;

/** How the status line names a target: `header · orderDate in step 4`, or an edge's two ends. */
export function targetName(canvas: Canvas, target: PaletteTarget): string {
  if (target.kind === 'field') return `${target.node.label} in step ${target.node.step}`;
  const label = (id: string) => canvas.nodes.find((n) => n.id === id)?.label ?? 'a node';
  const into = canvas.nodes.find((n) => n.id === target.edge.target);
  return `the edge from ${label(target.edge.source)} to ${label(target.edge.target)}${
    into ? ` in step ${into.step}` : ''
  }`;
}

/** Why `kind` cannot go on `target`, or null when it can (deliverables 2 and 3). */
export function targetRefusal(
  graph: MappingGraph,
  kind: PaletteKind,
  target: PaletteTarget,
): string | null {
  if (target.kind === 'edge') {
    const wrap = target.edge.wrap;
    if (!wrap) return 'that edge does not feed a mapping line or a variable';
    if (!takesInput(kind))
      return `${paletteLabel(kind)} takes no input: drop it on an output field`;
    const input = wrapInput(graph, { ...wrap, fn: kind });
    return isEditFailure(input as EditResult) ? (input as EditFailure).reason : null;
  }
  const node = target.node;
  if (!isField(node)) return 'only an output field or an edge takes a function';
  if (!takesInput(kind)) return null;
  const input = wrapInput(graph, { at: node.at, field: node.address.field, fn: kind });
  return isEditFailure(input as EditResult) ? (input as EditFailure).reason : null;
}

/** What a confirmed form inserts into: a step, a field or a variable, and one input of it. */
export interface PalettePlan {
  kind: PaletteKind;
  at: StepPath;
  /** The body the step is in. */
  scope: StepPath;
  /** The output field (its record path and field); none for a variable. */
  to?: { path: string; field: string };
  /** The input wrapped (`subExprs` indexes); empty for the whole value. */
  source: number[];
  /** The field or variable, as the canvas labels it: `header · orderDate`, `po`. */
  target: string;
  /** The step's number. */
  step: number;
}

/** The plan of a drop on a target the palette allows. */
export function planOf(canvas: Canvas, kind: PaletteKind, target: PaletteTarget): PalettePlan {
  if (target.kind === 'field') {
    const n = target.node;
    const address = n.address as { path: string; field: string };
    return {
      kind,
      at: n.at,
      scope: n.scope,
      to: { path: address.path, field: address.field },
      source: [],
      target: n.label,
      step: n.step,
    };
  }
  const wrap = target.edge.wrap as EdgeWrap;
  const into = canvas.nodes.find((n) => n.at.join('.') === wrap.at.join('.'));
  const field = wrap.field;
  const path = field === undefined ? undefined : wrap.target.slice(0, -` · ${field}`.length);
  return {
    kind,
    at: wrap.at,
    scope: wrap.at.slice(0, -1),
    ...(field !== undefined && path !== undefined ? { to: { path, field } } : {}),
    source: wrap.source,
    target: wrap.target,
    step: into?.step ?? 0,
  };
}

/**
 * Which input of an output field place mode may wrap (deliverable 5): the whole value, or one of
 * the inputs its edges stand for (what an edge drop chooses directly).
 */
export function wrapChoices(
  canvas: Canvas,
  node: CanvasNode,
): Array<{ key: string; label: string; source: number[] }> {
  const out = [{ key: '', label: 'The whole value', source: [] as number[] }];
  const field = node.address?.field;
  for (const e of canvas.edges) {
    const w = e.wrap;
    if (!w || w.field !== field || w.at.join('.') !== node.at.join('.') || w.source.length === 0) {
      continue;
    }
    const key = w.source.join('.');
    if (out.some((c) => c.key === key)) continue;
    const from = canvas.nodes.find((n) => n.id === e.source)?.label ?? 'an input';
    const into = canvas.nodes.find((n) => n.id === e.target);
    const where = into && into.kind !== 'target' ? ` into ${into.label}` : '';
    out.push({ key, label: `The input ${from}${where}`, source: w.source });
  }
  return out;
}

const IDENTIFIER = /^[A-Za-z_$][\w$]*$/;

/** The printed line of a field or variable with `value`: `orderDate: …,` or `const po = …;`. */
function lineOf(plan: PalettePlan, value: Expr): string {
  if (!plan.to) return `const ${plan.target} = ${printExpr(value)};`;
  const key = plan.to.field.split('.').at(-1) as string;
  return `${IDENTIFIER.test(key) ? key : `'${key}'`}: ${printExpr(value)},`;
}

/** `ctx.counters.next(…)` as the field's new value. */
function counterValue(graph: MappingGraph, plan: PalettePlan, spec: WrapSpec): Expr | EditFailure {
  if (spec.fn !== 'counters.next') return { kind: 'failure', reason: 'Not a counter' };
  const value = buildValue(graph, { scope: plan.scope, value: { kind: 'call', fn: spec } });
  return value;
}

/** The line the form shows: the field or variable as the insert would print it, or why not. */
export function previewLine(
  graph: MappingGraph,
  plan: PalettePlan,
  spec: WrapSpec,
): string | EditFailure {
  const value =
    spec.fn === 'counters.next'
      ? counterValue(graph, plan, spec)
      : wrappedValue(graph, {
          at: plan.at,
          ...(plan.to ? { field: plan.to.field } : {}),
          source: plan.source,
          fn: spec,
        });
  return isEditFailure(value as EditResult) ? (value as EditFailure) : lineOf(plan, value as Expr);
}

/** What the form says the function takes: the input it wraps, printed, or why it cannot. */
export function inputText(graph: MappingGraph, plan: PalettePlan): string {
  if (!takesInput(plan.kind)) return 'None: it gives the next number of its counter';
  const input = wrapInput(graph, {
    at: plan.at,
    ...(plan.to ? { field: plan.to.field } : {}),
    source: plan.source,
    fn: plan.kind,
  });
  return 'reason' in input ? `Cannot wrap it: ${input.reason}` : printExpr(input.input);
}

/** For an order-bound function, the step it will run in (REQ-SCR-007, Q-770); else null. */
export function orderNote(
  graph: MappingGraph,
  plan: PalettePlan,
  spec: WrapSpec | null,
): string | null {
  if (plan.kind !== 'counters.next' && plan.kind !== 'state.get') return null;
  const value =
    spec === null
      ? null
      : spec.fn === 'counters.next'
        ? counterValue(graph, plan, spec)
        : wrappedValue(graph, {
            at: plan.at,
            ...(plan.to ? { field: plan.to.field } : {}),
            source: plan.source,
            fn: spec,
          });
  const label =
    value === null || isEditFailure(value as EditResult)
      ? null
      : orderLabel({ kind: 'effect', expr: value as Expr }, graph.params[1]);
  const what = label ?? (plan.kind === 'counters.next' ? 'counter' : 'state');
  return `Order-bound (${what}): it runs in step ${plan.step}, in step order.`;
}

/**
 * The edit a confirmed form makes: a wrap (the edited graph or a refusal), or for a counter a
 * write of the field that `planWrite` makes or asks about first when the field is mapped.
 */
export function paletteEdit(
  graph: MappingGraph,
  plan: PalettePlan,
  spec: WrapSpec,
): { kind: 'wrap'; result: EditResult } | { kind: 'write'; request: WriteRequest | EditFailure } {
  if (spec.fn === 'counters.next') {
    if (!plan.to) {
      return { kind: 'write', request: { kind: 'failure', reason: 'Drop it on an output field' } };
    }
    const value = counterValue(graph, plan, spec);
    if (isEditFailure(value as EditResult)) return { kind: 'write', request: value as EditFailure };
    return {
      kind: 'write',
      request: { scope: plan.scope, to: plan.to, value: value as Expr, write: plan.at },
    };
  }
  return {
    kind: 'wrap',
    result: wrapValue(graph, {
      at: plan.at,
      ...(plan.to ? { field: plan.to.field } : {}),
      source: plan.source,
      fn: spec,
    }),
  };
}

// ---- announcements (deliverable 6) ----

export const pickedMessage = (kind: PaletteKind): string =>
  `Picked up ${paletteLabel(kind)}. Drop it on an edge or an output field; Escape puts it back.`;

export const overMessage = (kind: PaletteKind, name: string, refusal: string | null): string =>
  refusal === null
    ? `${paletteLabel(kind)} over ${name}.`
    : `${paletteLabel(kind)} cannot go on ${name}: ${refusal}.`;

export const refusedMessage = (kind: PaletteKind, name: string, refusal: string): string =>
  `Not inserted: ${paletteLabel(kind)} cannot go on ${name}: ${refusal}.`;

export const missedMessage = (kind: PaletteKind): string =>
  `${paletteLabel(kind)} was not dropped on an edge or an output field. Nothing changed.`;

export const cancelledMessage = (kind: PaletteKind): string =>
  `Put ${paletteLabel(kind)} back. Nothing changed.`;

export const placeMessage = (kind: PaletteKind): string =>
  `Place mode for ${paletteLabel(kind)}: click or tap an output field, or focus one on the canvas and press Enter. Escape leaves place mode.`;

export const leftPlaceMessage = (kind: PaletteKind): string =>
  `Left place mode for ${paletteLabel(kind)}. Nothing changed.`;

export const formMessage = (plan: PalettePlan): string =>
  `Set up ${paletteLabel(plan.kind)} for step ${plan.step}: ${plan.target}, then Insert.`;

export const insertedMessage = (plan: PalettePlan): string =>
  `Inserted ${paletteLabel(plan.kind)} into step ${plan.step}: ${plan.target}.`;
