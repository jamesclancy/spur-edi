'use client';
import type { EditFailure, EditResult, MappingGraph } from '@spur/mapping-graph';
import { isEditFailure } from '@spur/mapping-graph';
import {
  Button,
  cn,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogRoot,
  DialogTitle,
  focusRing,
} from '@spur/ui';
import { ViewportPortal } from '@xyflow/react';
import { type ReactNode, useCallback, useEffect, useId, useMemo, useState } from 'react';
import { type Canvas, type CanvasNode, NODE_HEIGHT, NODE_WIDTH } from '../../lib/mappings/canvas';
import {
  type CodeListOption,
  type FormField,
  type PaletteKind,
  paletteFields,
  paletteSpec,
} from '../../lib/mappings/canvas-forms';
import {
  cancelledMessage,
  formMessage,
  inputText,
  insertedMessage,
  leftPlaceMessage,
  missedMessage,
  orderNote,
  overMessage,
  PALETTE_GROUPS,
  type PalettePlan,
  type PaletteTarget,
  paletteEdit,
  paletteLabel,
  pickedMessage,
  placeMessage,
  planOf,
  previewLine,
  refusedMessage,
  targetName,
  targetRefusal,
  wrapChoices,
} from '../../lib/mappings/canvas-palette';
import type { WriteRequest } from '../../lib/mappings/canvas-write';
import { type DropState, usePointerDrag } from './use-step-drag';
import type { WriteOptions } from './write-choice-dialog';

const control = cn(
  'rounded-md border border-border bg-surface px-2 py-1 text-sm text-fg',
  focusRing,
);

/** The place a pointer event's target stands for: an edge's drop zone, else a node. */
function placeOf(target: EventTarget | null): string | null {
  if (!(target instanceof Element)) return null;
  const zone = target.closest('[data-palette-target]')?.getAttribute('data-palette-target');
  if (zone) return zone;
  const id = target.closest<HTMLElement>('.react-flow__node')?.dataset.id;
  return id === undefined ? null : `node:${id}`;
}

interface PaletteFormProps {
  graph: MappingGraph;
  plan: PalettePlan;
  /** Place mode: which input to wrap (the whole value, or one of its inputs). */
  choices?: Array<{ key: string; label: string; source: number[] }>;
  codeLists: readonly CodeListOption[];
  onInsert: (plan: PalettePlan, values: Record<string, string>) => string | null;
  onCancel: () => void;
  returnFocus: () => HTMLElement | null;
}

/**
 * The form after a drop (WP-923 deliverable 4): the function's settings, the input it wraps and
 * the printed line; an order-bound function says which step it runs in. Nothing changes until
 * Insert; Escape and Cancel change nothing.
 */
export function PaletteForm({
  graph,
  plan: dropped,
  choices,
  codeLists,
  onInsert,
  onCancel,
  returnFocus,
}: PaletteFormProps) {
  const ids = useId();
  const [values, setValues] = useState<Record<string, string>>({});
  const [choice, setChoice] = useState('');
  const [error, setError] = useState<string | null>(null);
  const plan = useMemo(() => {
    const picked = choices?.find((c) => c.key === choice);
    return picked ? { ...dropped, source: picked.source } : dropped;
  }, [dropped, choices, choice]);
  const fields = useMemo(
    () => paletteFields(plan.kind, codeLists, values.list),
    [plan.kind, codeLists, values.list],
  );
  const current = (f: FormField) =>
    values[f.name] ?? (f.kind === 'select' ? (f.options?.[0]?.value ?? '') : '');
  const filled = Object.fromEntries(fields.map((f) => [f.name, current(f)]));
  const spec = paletteSpec(plan.kind, filled);
  const line = 'reason' in spec ? spec : previewLine(graph, plan, spec);
  const note = orderNote(graph, plan, 'reason' in spec ? null : spec);
  const label = paletteLabel(plan.kind);
  const set = (name: string, value: string) => {
    setValues((v) => ({ ...v, [name]: value }));
    setError(null);
  };

  const fieldControl = (f: FormField) => {
    const id = `${ids}-${f.name}`;
    const text = `${f.label}${f.optional ? ' (optional)' : ''}`;
    return (
      <span key={f.name} className="flex flex-col gap-1">
        <label htmlFor={id}>{text}</label>
        {f.kind === 'select' ? (
          <select
            id={id}
            className={control}
            value={current(f)}
            onChange={(e) => set(f.name, e.target.value)}
          >
            {f.options?.map((o) => (
              <option key={o.value} value={o.value}>
                {o.label}
              </option>
            ))}
          </select>
        ) : (
          <input
            id={id}
            className={control}
            inputMode={f.kind === 'number' ? 'numeric' : undefined}
            value={current(f)}
            onChange={(e) => set(f.name, e.target.value)}
          />
        )}
      </span>
    );
  };

  return (
    <DialogRoot
      open
      onOpenChange={(open) => {
        if (!open) onCancel();
      }}
    >
      <DialogContent
        className="max-w-2xl"
        onCloseAutoFocus={(event) => {
          const back = returnFocus();
          if (!back) return;
          event.preventDefault();
          back.focus();
        }}
      >
        <DialogTitle className="text-lg font-semibold">Insert {label}</DialogTitle>
        <DialogDescription className="mt-1 text-sm">
          Into step {plan.step}: {plan.target}. Nothing changes until you insert.
        </DialogDescription>
        <form
          className="mt-3 flex flex-col gap-3 text-sm"
          onSubmit={(event) => {
            event.preventDefault();
            setError(onInsert(plan, filled));
          }}
        >
          {choices && choices.length > 1 && (
            <label className="flex flex-col gap-1">
              Wrap
              <select
                className={control}
                value={choice}
                onChange={(e) => {
                  setChoice(e.target.value);
                  setError(null);
                }}
              >
                {choices.map((c) => (
                  <option key={c.key} value={c.key}>
                    {c.label}
                  </option>
                ))}
              </select>
            </label>
          )}
          <div className="flex flex-wrap items-end gap-3">{fields.map(fieldControl)}</div>
          <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1">
            <dt className="font-semibold">Input</dt>
            <dd>
              <code className="break-all">{inputText(graph, plan)}</code>
            </dd>
            <dt className="font-semibold">Printed line</dt>
            <dd>
              {typeof line === 'string' ? (
                <code className="break-all" data-testid="palette-line">
                  {line}
                </code>
              ) : (
                <span>Not ready: {line.reason}.</span>
              )}
            </dd>
          </dl>
          {note && <p className="font-semibold">{note}</p>}
          {error && (
            <p role="alert" className="font-semibold">
              Not inserted: {error}.
            </p>
          )}
          <div className="flex justify-end gap-2">
            <DialogClose asChild>
              <Button variant="secondary">Cancel</Button>
            </DialogClose>
            <Button type="submit">Insert</Button>
          </div>
        </form>
      </DialogContent>
    </DialogRoot>
  );
}

const ZONE_STYLE: Record<'allowed' | 'over' | 'refused', string> = {
  allowed: 'border-accent bg-surface',
  over: 'border-accent bg-accent text-bg',
  refused: 'border-border bg-muted opacity-40',
};

export interface FunctionPalette {
  /** The palette, above the canvas (the studio column is narrow); null for viewers (REQ-WEB-004). */
  palette: ReactNode;
  /** The drop zones at the edges' midpoints, inside React Flow; shown while a function is dragged. */
  zones: ReactNode;
  /** The form after a drop or a place-mode choice. */
  form: ReactNode;
  /** How a node shows while a function is dragged or placed. */
  stateOf: (node: CanvasNode) => DropState | undefined;
  /** Why a node refuses the function, while the pointer is over it. */
  reasonOf: (node: CanvasNode) => string | undefined;
  /** In place mode, chooses a node (a click, a tap or Enter); false when not placing. */
  choose: (node: CanvasNode) => boolean;
}

/**
 * The function palette (WP-923): drag a function onto an edge or an output field with the canvas's
 * pointer drag (use-step-drag.ts), or press "Insert…" and click, tap or press Enter on an output
 * field (place mode, WCAG 2.5.7). Every pick-up, target, result and refusal is announced.
 */
export function useFunctionPalette({
  graph,
  canvas,
  codeLists,
  editable,
  apply,
  write,
  announce,
  focusNode,
  nodeEl,
}: {
  graph: MappingGraph;
  canvas: Canvas;
  codeLists: readonly CodeListOption[];
  editable: boolean;
  apply: (result: EditResult, done: string) => boolean;
  write: (request: WriteRequest | EditFailure, options: WriteOptions) => void;
  announce: (message: string) => void;
  /** Moves the canvas's roving focus to a node. */
  focusNode: (id: string) => void;
  /** The element of a node, found again after an edit. */
  nodeEl: (node: CanvasNode | undefined) => () => HTMLElement | null;
}): FunctionPalette {
  const ids = useId();
  const [placing, setPlacing] = useState<PaletteKind | null>(null);
  const [pending, setPending] = useState<{
    plan: PalettePlan;
    choices?: ReturnType<typeof wrapChoices>;
    node?: CanvasNode;
  } | null>(null);

  const resolve = useCallback(
    (key: string): PaletteTarget | null => {
      const [kind, id] = [key.slice(0, key.indexOf(':')), key.slice(key.indexOf(':') + 1)];
      if (kind === 'edge') {
        const edge = canvas.edges.find((e) => e.id === id);
        return edge ? { kind: 'edge', edge } : null;
      }
      const node = canvas.nodes.find((n) => n.id === id);
      return node ? { kind: 'field', node } : null;
    },
    [canvas],
  );
  const open = useCallback(
    (kind: PaletteKind, target: PaletteTarget, place: boolean) => {
      const plan = planOf(canvas, kind, target);
      const node =
        target.kind === 'field'
          ? target.node
          : canvas.nodes.find((n) => n.id === target.edge.target);
      const choices =
        place && target.kind === 'field' && kind !== 'counters.next'
          ? wrapChoices(canvas, target.node)
          : undefined;
      announce(formMessage(plan));
      setPending({ plan, ...(choices ? { choices } : {}), ...(node ? { node } : {}) });
    },
    [canvas, announce],
  );

  const drag = usePointerDrag<PaletteKind, string>({
    placeOf: (_kind, target) => placeOf(target),
    onStart: (kind) => announce(pickedMessage(kind)),
    onOver: (kind, key) => {
      const target = resolve(key);
      if (target)
        announce(overMessage(kind, targetName(canvas, target), targetRefusal(graph, kind, target)));
    },
    onDrop: (kind, key) => {
      const target = key === null ? null : resolve(key);
      if (!target) {
        announce(missedMessage(kind));
        return;
      }
      const refusal = targetRefusal(graph, kind, target);
      if (refusal !== null) announce(refusedMessage(kind, targetName(canvas, target), refusal));
      else open(kind, target, false);
    },
    onCancel: (kind) => announce(cancelledMessage(kind)),
  });
  const dragging = drag.active;
  const active = dragging?.item ?? placing;

  /** Why each target refuses the function in hand, by key (`node:…`, `edge:…`); null allows. */
  const refusals = useMemo(() => {
    const out = new Map<string, string | null>();
    if (active === null) return out;
    for (const node of canvas.nodes) {
      if (node.kind === 'target' && node.address?.field !== undefined) {
        out.set(`node:${node.id}`, targetRefusal(graph, active, { kind: 'field', node }));
      }
    }
    if (dragging) {
      for (const edge of canvas.edges) {
        if (edge.wrap)
          out.set(`edge:${edge.id}`, targetRefusal(graph, active, { kind: 'edge', edge }));
      }
    }
    return out;
  }, [active, dragging, graph, canvas]);

  const stateOf = useCallback(
    (node: CanvasNode): DropState | undefined => {
      if (active === null) return undefined;
      const key = `node:${node.id}`;
      if (!refusals.has(key)) return 'dim';
      const allowed = refusals.get(key) === null;
      if (dragging?.over === key) return allowed ? 'over' : 'refused-over';
      return allowed ? 'allowed' : 'refused';
    },
    [active, refusals, dragging],
  );
  const reasonOf = useCallback(
    (node: CanvasNode) => {
      const key = `node:${node.id}`;
      const why = refusals.get(key);
      return why && (placing !== null || dragging?.over === key) ? why : undefined;
    },
    [refusals, placing, dragging],
  );

  // Place mode: Escape leaves it (WCAG 2.5.7 alternative to dragging).
  useEffect(() => {
    if (placing === null) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      e.stopPropagation();
      setPlacing(null);
      announce(leftPlaceMessage(placing));
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [placing, announce]);

  const startPlace = useCallback(
    (kind: PaletteKind) => {
      setPlacing(kind);
      announce(placeMessage(kind));
      const first = canvas.nodes.find(
        (n) =>
          n.kind === 'target' &&
          n.address?.field !== undefined &&
          targetRefusal(graph, kind, { kind: 'field', node: n }) === null,
      );
      if (first) focusNode(first.id);
    },
    [canvas, graph, announce, focusNode],
  );

  const choose = useCallback(
    (node: CanvasNode): boolean => {
      if (placing === null) return false;
      const target: PaletteTarget = { kind: 'field', node };
      const refusal = targetRefusal(graph, placing, target);
      if (refusal !== null) {
        announce(overMessage(placing, targetName(canvas, target), refusal));
        return true;
      }
      setPlacing(null);
      open(placing, target, true);
      return true;
    },
    [placing, graph, canvas, announce, open],
  );

  const onInsert = useCallback(
    (plan: PalettePlan, values: Record<string, string>): string | null => {
      const spec = paletteSpec(plan.kind, values);
      if ('reason' in spec) return spec.reason;
      const edit = paletteEdit(graph, plan, spec);
      const back = nodeEl(pending?.node);
      if (edit.kind === 'wrap') {
        if (isEditFailure(edit.result)) return edit.result.reason;
        setPending(null);
        apply(edit.result, insertedMessage(plan));
        return null;
      }
      if ('reason' in edit.request) return edit.request.reason;
      setPending(null);
      // Through planWrite: a mapped field asks to replace or combine first (WP-922).
      write(edit.request, {
        done: insertedMessage(plan),
        source: paletteLabel(plan.kind),
        returnFocus: back,
      });
      return null;
    },
    [graph, apply, write, nodeEl, pending],
  );

  const palette = editable ? (
    <aside aria-labelledby={`${ids}-title`} className="flex flex-col gap-2 text-sm">
      <h3 id={`${ids}-title`} className="font-semibold">
        Functions
      </h3>
      <p id={`${ids}-hint`} className="text-xs text-fg-muted">
        Drag a function onto an edge or an output field, or press Insert… and choose an output
        field.
      </p>
      <div className="flex flex-wrap gap-4">
        {PALETTE_GROUPS.map(({ group, kinds }) => (
          <section key={group} aria-label={group} className="flex flex-col gap-1">
            <h4 className="text-xs font-semibold text-fg-muted">{group}</h4>
            <ul className="flex flex-col gap-1" data-testid="palette-group">
              {kinds.map((kind) => {
                const label = paletteLabel(kind);
                return (
                  <li
                    key={kind}
                    data-testid="palette-entry"
                    data-kind={kind}
                    data-active={active === kind ? '' : undefined}
                    className={cn(
                      'flex w-64 items-center justify-between gap-1 rounded-md border border-border bg-surface px-2 py-1',
                      active === kind && 'outline-2 outline-accent',
                    )}
                  >
                    {/* The drag handle; out of the tab order: Insert… is the keyboard and
                      single-pointer way (WCAG 2.5.7). */}
                    <button
                      type="button"
                      tabIndex={-1}
                      aria-label={`Drag ${label}`}
                      onPointerDown={(e) => {
                        if (e.button === 0) drag.start(kind, e);
                      }}
                      onClick={() => {
                        if (!drag.takeClick()) startPlace(kind);
                      }}
                      className={cn(
                        'min-w-0 flex-1 cursor-grab touch-none truncate text-left',
                        focusRing,
                      )}
                    >
                      {label}
                    </button>
                    <button
                      type="button"
                      aria-describedby={`${ids}-hint`}
                      onClick={() => startPlace(kind)}
                      className={cn('rounded border border-border px-1 text-xs', focusRing)}
                    >
                      Insert…<span className="sr-only"> {label}</span>
                    </button>
                  </li>
                );
              })}
            </ul>
          </section>
        ))}
      </div>
      {placing !== null && (
        <p className="text-xs font-semibold">
          Placing {paletteLabel(placing)}: choose an output field. Escape leaves place mode.
        </p>
      )}
    </aside>
  ) : null;

  const byId = useMemo(() => new Map(canvas.nodes.map((n) => [n.id, n])), [canvas]);
  const zones =
    dragging === null ? null : (
      <ViewportPortal>
        {canvas.edges.flatMap((edge) => {
          const key = `edge:${edge.id}`;
          const from = byId.get(edge.source);
          const to = byId.get(edge.target);
          if (!refusals.has(key) || !from || !to) return [];
          const allowed = refusals.get(key) === null;
          const over = dragging.over === key;
          const state = !allowed ? 'refused' : over ? 'over' : 'allowed';
          const x = (from.position.x + NODE_WIDTH + to.position.x) / 2;
          const y = (from.position.y + to.position.y + NODE_HEIGHT) / 2;
          return [
            <div
              key={edge.id}
              data-palette-target={key}
              data-label={`${from.label} → ${to.label}`}
              data-drop={state}
              aria-hidden="true"
              title={refusals.get(key) ?? undefined}
              style={{
                position: 'absolute',
                transform: `translate(-50%, -50%) translate(${x}px, ${y}px)`,
                pointerEvents: 'all',
              }}
              className={cn(
                'nodrag nopan flex h-6 min-w-6 items-center justify-center rounded-full border-2 px-1 text-xs font-semibold',
                ZONE_STYLE[state],
              )}
            >
              {over && !allowed ? refusals.get(key) : '+'}
            </div>,
          ];
        })}
      </ViewportPortal>
    );

  const form = pending && (
    <PaletteForm
      graph={graph}
      plan={pending.plan}
      {...(pending.choices ? { choices: pending.choices } : {})}
      codeLists={codeLists}
      onInsert={onInsert}
      onCancel={() => {
        setPending(null);
        announce('Not inserted. Nothing changed.');
      }}
      returnFocus={nodeEl(pending.node)}
    />
  );

  return { palette, zones, form, stateOf, reasonOf, choose };
}
