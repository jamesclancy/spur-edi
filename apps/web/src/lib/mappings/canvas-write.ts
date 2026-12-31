// Writing a field from the canvas (WP-922, REQ-WEB-024): every path that writes an output field (a
// drop from a grammar pane, a connection from a read handle, the map command and the "Add a mapping
// line" form) builds a WriteRequest and plans it here. A field no step sets yet is written at once,
// as before; a field the write already sets asks the user to replace or combine it (Q-1171), and
// nothing changes until the dialog (write-choice-dialog.tsx) confirms a choice. This is the only
// module of apps/web that calls `addWrite`; the only write with a mode whose graph is kept is
// `writeChoice`, which takes the dialog's result (a probe for refusals keeps none).
import {
  addWrite,
  type CombineForm,
  combineValue,
  type EditFailure,
  type EditResult,
  type Expr,
  type FieldAddress,
  isEditFailure,
  type MappingGraph,
  printStep,
  type StepPath,
  writeState,
} from '@spur/mapping-graph';

/** A write of `value` to the output field `to` in `scope`, as `addWrite` takes it, minus a mode. */
export interface WriteRequest {
  scope: StepPath;
  to: FieldAddress;
  value: Expr;
  /** The step of the canvas node dropped on; none for the form and the map command. */
  write?: StepPath;
  repeat?: string;
}

/** What the confirm dialog chose: replace the current value, or combine it (Q-1171). */
export type WriteChoice = { mode: 'replace' } | { mode: 'combine'; combine: CombineForm };

type Mapped = Extract<ReturnType<typeof writeState>, { mapped: true }>;

/** A write to a mapped field, waiting for the user's choice. */
export interface AskWrite {
  kind: 'ask';
  request: WriteRequest;
  /** The field, as the canvas labels it: `header · orderNumber`. */
  field: string;
  /** The number of the step that sets it, as the step list counts. */
  step: number;
  current: Expr;
  /** The order-bound calls in the current value that replace removes (`counter k`), or null. */
  removes: string | null;
}

/** A planned write: the edited graph, a refusal with its reason, or a question for the user. */
export type PlannedWrite = EditResult | AskWrite;

export const isAsk = (plan: PlannedWrite): plan is AskWrite => plan.kind === 'ask';

/**
 * Plans a write (WP-922 deliverables 1 to 3). A refusal of the write itself (a field whose value
 * holds other fields, a write that passes its fields as an expression, a name not visible there,
 * more than one output document) comes back before any question, so the dialog never opens for a
 * write no choice could make.
 */
export function planWrite(graph: MappingGraph, request: WriteRequest | EditFailure): PlannedWrite {
  if ('reason' in request) return request;
  const state = writeState(graph, request);
  if (isEditFailure(state as EditResult)) return state as EditFailure;
  if (!(state as { mapped: boolean }).mapped) return addWrite(graph, request);
  // Replace and combine make the same join (the combined value only adds the current one, which
  // the write already sees), so a replace that would be refused stands for both. The probe's
  // graph is dropped: only its refusal is used.
  const probe = addWrite(graph, { ...request, mode: 'replace' });
  if (isEditFailure(probe)) return probe;
  const mapped = state as Mapped;
  return {
    kind: 'ask',
    request,
    field: `${request.to.path} · ${request.to.field}`,
    step: mapped.number,
    current: mapped.current,
    removes: mapped.removesLabel,
  };
}

/** The write with the dialog's choice: the only call in apps/web that gives `addWrite` a mode. */
export function writeChoice(graph: MappingGraph, ask: AskWrite, choice: WriteChoice): EditResult {
  return addWrite(graph, { ...ask.request, ...choice });
}

/** An expression as the printer writes it, on one line. */
export function printExpr(e: Expr): string {
  return printStep({ kind: 'effect', expr: e }).replace(/;$/, '').replace(/\n\s*/g, ' ');
}

const IDENTIFIER = /^[A-Za-z_$][\w$]*$/;

/** The line a choice prints for the field: `orderNumber: po ?? inn.value('BGM', '1004'),`. */
export function choiceLine(ask: AskWrite, choice: WriteChoice): string {
  const key = ask.request.to.field.split('.').at(-1) as string;
  const value =
    choice.mode === 'replace'
      ? ask.request.value
      : combineValue(ask.current, ask.request.value, choice.combine);
  return `${IDENTIFIER.test(key) ? key : `'${key}'`}: ${printExpr(value)},`;
}

/** The status line while the dialog is open (deliverable 4). */
export const askMessage = (ask: AskWrite): string =>
  `${ask.field} is already mapped in step ${ask.step}: choose replace or combine.`;

/** The status line after a confirmed choice. */
export function choiceMessage(ask: AskWrite, choice: WriteChoice, source: string): string {
  const what =
    choice.mode === 'replace'
      ? `Replaced ${ask.field} in step ${ask.step} with ${source}`
      : choice.combine.form === 'first'
        ? `Combined ${ask.field} in step ${ask.step} with ${source}: the first that is present`
        : `Combined ${ask.field} in step ${ask.step} with ${source}: joined as text`;
  return `${what}.`;
}
