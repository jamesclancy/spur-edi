import * as fc from 'fast-check';
import { withBody } from '../src/edit.ts';
import {
  addLoop,
  addVariable,
  addWrite,
  canMoveStep,
  type EditResult,
  type Expr,
  isEditFailure,
  listSteps,
  type MappingGraph,
  moveStep,
  removeStep,
  type Step,
  type StepPath,
  stepsIn,
} from '../src/index.ts';

// WP-831 AC2 and AC4: random single-step edits of a parsed script, made through the WP-833 edit
// operations the canvas uses.

/** A single-step edit: what it did, where the step was before and where it is after. */
export interface GeneratedEdit {
  graph: MappingGraph;
  kind: 'remove' | 'move' | 'insert' | 'change';
  /** The step's path in the parsed graph (remove, move, change). */
  from?: StepPath;
  /** The step's path in the edited graph (move, insert, change). */
  to?: StepPath;
}

export const editChoice = fc.record({
  op: fc.nat(4),
  pick: fc.nat(1_000),
  to: fc.nat(1_000),
  variant: fc.nat(5),
});
export type EditChoice = typeof editChoice extends fc.Arbitrary<infer T> ? T : never;

const VALUES: Expr[] = [
  { kind: 'ref', path: ['a'] },
  { kind: 'lit', value: 'x' },
  { kind: 'lit', value: 16, raw: '0x10' },
];
const WRITES = [
  { path: 'header', field: 'orderNumber' },
  { path: 'header', field: 'note' },
  { path: 'lines/line', field: 'item' },
];

const done = (result: EditResult): MappingGraph | null => (isEditFailure(result) ? null : result);

/**
 * Applies one edit to `graph`: removes or moves a step, adds a variable, a loop or a write, or
 * joins a field into a write. Returns null when no such edit is allowed.
 */
export function applyEdit(graph: MappingGraph, choice: EditChoice): GeneratedEdit | null {
  const steps = listSteps(graph);
  const scopes: StepPath[] = [[], ...steps.filter((s) => s.step.kind === 'loop').map((s) => s.at)];
  const scope = scopes[choice.pick % scopes.length] as StepPath;
  const added = (edited: MappingGraph | null): GeneratedEdit | null => {
    if (!edited) return null;
    // The edited step is the one of the scope that lost its span.
    const body = stepsIn(edited, scope) as readonly Step[];
    const i = body.findIndex((s) => s.span === undefined);
    if (i < 0) return null;
    const to = [...scope, i];
    return body[i]?.layout
      ? { graph: edited, kind: 'change', from: to, to }
      : { graph: edited, kind: 'insert', to };
  };
  for (let k = 0; k < steps.length && choice.op <= 1; k++) {
    const at = (steps[(choice.pick + k) % steps.length] as { at: StepPath }).at;
    if (choice.op === 0) {
      const edited = done(removeStep(graph, at));
      if (edited) return { graph: edited, kind: 'remove', from: at };
      continue;
    }
    const length = (stepsIn(graph, at.slice(0, -1)) as readonly Step[]).length;
    for (let t = 0; t < length; t++) {
      const to = (choice.to + t) % length;
      if (!canMoveStep(graph, at, to)) continue;
      const edited = done(moveStep(graph, at, to));
      if (edited) return { graph: edited, kind: 'move', from: at, to: [...at.slice(0, -1), to] };
    }
    // WP-834 round 4: code nodes are fixed anchors, and code that rebinds a name a step uses turns
    // every move off; the generated scripts declare `r` and `v` in code, so they allow no move.
    // How a moved step prints does not depend on whether the move is safe, so these printing
    // properties then move it unchecked, as a hand edit in the code view would. Return and
    // continue steps still stay last.
    const body = stepsIn(graph, at.slice(0, -1)) as readonly Step[];
    const from = at.at(-1) as number;
    const to = choice.to % length;
    const last = body.at(-1)?.kind === 'return' || body.at(-1)?.kind === 'continue';
    const end = last ? length - 1 : length;
    if (to !== from && from < end && to < end) {
      const edited = withBody(graph, at.slice(0, -1), (b) => {
        const [moved] = b.splice(from, 1);
        b.splice(to, 0, moved as Step);
        return b;
      });
      return { graph: edited, kind: 'move', from: at, to: [...at.slice(0, -1), to] };
    }
  }
  switch (choice.op) {
    case 2:
      return added(
        done(
          addVariable(graph, {
            scope,
            name: 'added',
            from:
              choice.variant % 2 === 0
                ? { path: 'BGM', field: '1004' }
                : { path: 'SG25/LIN', field: '1082' },
          }),
        ),
      );
    case 3:
      return added(
        done(
          addLoop(graph, { scope, item: 'added', path: choice.variant % 2 ? 'SG25' : 'SG25/LIN' }),
        ),
      );
    case 4:
      return added(
        done(
          addWrite(graph, {
            scope,
            to: WRITES[choice.variant % WRITES.length] as { path: string; field: string },
            value: VALUES[choice.to % VALUES.length] as Expr,
            mode: 'replace',
          }),
        ),
      );
    default:
      return null;
  }
}
