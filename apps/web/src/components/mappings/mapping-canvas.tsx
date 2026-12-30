'use client';
import '@xyflow/react/dist/style.css';
import type { EditResult, MappingGraph, StepPath } from '@spur/mapping-graph';
import { isEditFailure, moveStep, removeStep } from '@spur/mapping-graph';
import { Button, cn, focusRing } from '@spur/ui';
import {
  Background,
  type Connection,
  Controls,
  type Edge,
  Handle,
  MarkerType,
  type Node,
  type NodeProps,
  Position,
  ReactFlow,
} from '@xyflow/react';
import {
  type DragEvent,
  type FormEvent,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  type CanvasKind,
  type CanvasNode,
  canConnect,
  connectWrite,
  dropWrite,
  fieldOptions,
  graphToCanvas,
  NODE_HEIGHT,
  NODE_WIDTH,
  parseHandleData,
  scopeOptions,
  writeField,
} from '../../lib/mappings/canvas';
import type { CodeListOption } from '../../lib/mappings/canvas-forms';
import type { StudioGrammars } from '../../lib/mappings/docs';
import { HANDLE_MIME } from '../../lib/mappings/handles';
import { CanvasStepForm } from './canvas-step-form';

// Type aliases, not interfaces: React Flow node data must be assignable to Record<string, unknown>.
type CardData = {
  node: CanvasNode;
  editable: boolean;
  onDropField: (node: CanvasNode, event: DragEvent<HTMLElement>) => void;
  onEditInCode: (node: CanvasNode) => void;
};
type CardNode = Node<CardData, 'card'>;

const KIND_NAME: Record<CanvasKind, string> = {
  read: 'read',
  context: 'context value',
  function: 'function',
  variable: 'variable',
  loop: 'loop',
  guard: 'guard',
  action: 'action',
  return: 'return',
  code: 'code, read-only',
  target: 'output field',
};
const KIND_STYLE: Record<CanvasKind, string> = {
  read: 'border-l-4 border-l-accent',
  context: 'border-l-4 border-l-accent border-dotted',
  function: 'border-l-4 border-l-fg rounded-xl',
  variable: 'border-l-4 border-l-fg-muted',
  loop: 'border-l-4 border-l-fg border-dashed',
  guard: 'border-l-4 border-l-danger',
  action: 'border-l-4 border-l-fg border-double',
  return: 'border-l-4 border-l-fg',
  // Grey and read-only (deliverable 2): only the Code tab edits it.
  code: 'border-dashed bg-muted text-fg-muted',
  target: 'border-r-4 border-r-accent',
};
const select = cn(
  'rounded-md border border-border bg-surface px-2 py-1 text-sm text-fg',
  focusRing,
);

const droppable = (node: CanvasNode) => node.kind === 'target' && node.address?.field !== undefined;
const fieldSource = (node: CanvasNode) => node.kind === 'read' && node.address?.field !== undefined;

function Card({ data }: NodeProps<CardNode>) {
  const { node, editable, onDropField, onEditInCode } = data;
  const accepts = editable && droppable(node);
  return (
    <article
      data-testid="canvas-node"
      data-kind={node.kind}
      data-step={node.step}
      data-label={node.label}
      aria-label={`Step ${node.step}, ${KIND_NAME[node.kind]}: ${node.label}${node.order ? `, order-bound (${node.order})` : ''}`}
      onDragOver={(e) => {
        if (!accepts || !Array.from(e.dataTransfer.types).includes(HANDLE_MIME)) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = 'link';
      }}
      onDrop={(e) => {
        if (accepts) onDropField(node, e);
      }}
      style={{ width: NODE_WIDTH, minHeight: NODE_HEIGHT }}
      className={cn(
        'flex flex-col gap-0.5 rounded-md border border-border bg-surface px-2 py-1 text-xs text-fg shadow-sm',
        KIND_STYLE[node.kind],
      )}
    >
      {node.kind !== 'read' && (
        <Handle type="target" position={Position.Left} isConnectable={accepts} />
      )}
      <span className="flex items-center gap-1">
        <span className="rounded bg-muted px-1 font-semibold tabular-nums">{node.step}</span>
        <span className="text-fg-muted">{KIND_NAME[node.kind]}</span>
      </span>
      {node.code ? (
        <pre className="overflow-hidden whitespace-pre font-mono text-[11px] leading-tight">
          {node.code.lines.join('\n')}
        </pre>
      ) : (
        <span className="truncate font-mono" title={node.label}>
          {node.label}
        </span>
      )}
      {node.order && <span className="truncate font-semibold">Order-bound: {node.order}</span>}
      {node.code && (
        <button
          type="button"
          className={cn(
            'nodrag nopan self-start rounded border border-border px-1 text-fg',
            focusRing,
          )}
          // A name of its own per node (the visible text starts it, WCAG 2.5.3).
          aria-label={`Edit in code: step ${node.step}, ${node.label.length > 40 ? `${node.label.slice(0, 40)}…` : node.label}`}
          onClick={(e) => {
            // The node's own click opens the code too; once is enough.
            e.stopPropagation();
            onEditInCode(node);
          }}
        >
          Edit in code
        </button>
      )}
      {node.loop && node.kind !== 'loop' && (
        <span className="truncate text-fg-muted">in {node.loop}</span>
      )}
      {node.kind !== 'target' && (
        <Handle
          type="source"
          position={Position.Right}
          isConnectable={editable && fieldSource(node)}
        />
      )}
    </article>
  );
}

const nodeTypes = { card: Card };

export interface MappingCanvasProps {
  graph: MappingGraph;
  /** Called with the edited graph. Without it the canvas is read-only (viewers, REQ-WEB-004). */
  onChange?: (graph: MappingGraph) => void;
  /** The input and output grammars, so the keyboard form offers every field. */
  grammars?: StudioGrammars;
  /** The tenant's code lists, for the code-list picker. */
  codeLists?: readonly CodeListOption[];
  /**
   * Opens the Code tab at a code node's line. A stub until WP-835 adds the tabs: without it the
   * canvas says which line to open.
   */
  onEditInCode?: (target: { line: number; at: StepPath }) => void;
}

/**
 * A mapping graph as a React Flow canvas (WP-833, REQ-WEB-015): read, variable, loop and output
 * field nodes numbered with their step, laid out by kind (nothing is stored). Dropping an input
 * field from a grammar pane on an output field, or connecting a read handle to one, adds a
 * mapping line in that field's scope. The step list moves and removes steps, offering only moves
 * that keep every variable before its use; it and the "Add a mapping line" form are the keyboard
 * alternatives to dragging (REQ-WEB-007). Every edit goes through the graph library.
 */
export function MappingCanvas({
  graph,
  onChange,
  grammars,
  codeLists = [],
  onEditInCode,
}: MappingCanvasProps) {
  const canvas = useMemo(() => graphToCanvas(graph), [graph]);
  const [message, setMessage] = useState('');
  const editable = onChange !== undefined;
  const ids = useId();

  const apply = useCallback(
    (result: EditResult, done: string): boolean => {
      if (isEditFailure(result)) {
        setMessage(`Not changed: ${result.reason}.`);
        return false;
      }
      setMessage(done);
      onChange?.(result);
      return true;
    },
    [onChange],
  );

  // After Up or Down, focus follows the moved step to its new row; after Remove it goes to the
  // row that took the removed step's place, else the one before it, else its loop's row. In that
  // row: the same button if it is still offered, else a move button, else the row (WCAG 2.4.3).
  const list = useRef<HTMLOListElement>(null);
  const follow = useRef<{ at: readonly number[]; action: string } | null>(null);
  useEffect(() => {
    const pending = follow.current;
    if (!pending) return;
    follow.current = null;
    const { at, action } = pending;
    const i = at.at(-1) as number;
    const keys = [at, [...at.slice(0, -1), i - 1], at.slice(0, -1)].map((k) => k.join('.'));
    const row = keys
      .map((k) => list.current?.querySelector<HTMLElement>(`li[data-at="${k}"]`))
      .find((r) => r);
    if (!row) return;
    const enabled = (a: string) =>
      row.querySelector<HTMLElement>(`button[data-action="${a}"]:not(:disabled)`);
    (enabled(action) ?? enabled('up') ?? enabled('down') ?? row).focus();
  }, [canvas]);

  const onDropField = useCallback(
    (target: CanvasNode, event: DragEvent<HTMLElement>) => {
      event.preventDefault();
      const data = parseHandleData(event.dataTransfer.getData(HANDLE_MIME));
      if (data?.side !== 'from' || data.field === undefined) {
        setMessage('Drop an input field on an output field.');
        return;
      }
      const from = { path: data.path, field: data.field };
      apply(
        dropWrite(graph, target, from),
        `Added a mapping line from ${from.path} · ${from.field} to ${target.label}.`,
      );
    },
    [graph, apply],
  );

  const editInCode = useCallback(
    (line: number, at: StepPath) => {
      if (onEditInCode) onEditInCode({ line, at });
      else setMessage(`This is code: edit it in the Code tab at line ${line}.`);
    },
    [onEditInCode],
  );
  const onEditNode = useCallback(
    (node: CanvasNode) => {
      if (node.code) editInCode(node.code.line, node.at);
    },
    [editInCode],
  );

  const nodes = useMemo(
    (): CardNode[] =>
      canvas.nodes.map((node) => ({
        id: node.id,
        type: 'card',
        position: node.position,
        initialWidth: NODE_WIDTH,
        initialHeight: NODE_HEIGHT,
        data: { node, editable, onDropField, onEditInCode: onEditNode },
      })),
    [canvas, editable, onDropField, onEditNode],
  );
  const edges = useMemo(
    (): Edge[] => canvas.edges.map((e) => ({ ...e, markerEnd: { type: MarkerType.ArrowClosed } })),
    [canvas],
  );

  const onConnect = (c: Connection) => {
    const target = canvas.nodes.find((n) => n.id === c.target);
    apply(
      connectWrite(graph, canvas, c.source, c.target),
      `Added a mapping line to ${target?.label}.`,
    );
  };

  const options = useMemo(() => fieldOptions(canvas, grammars), [canvas, grammars]);
  const scopes = useMemo(() => scopeOptions(canvas), [canvas]);
  const [input, setInput] = useState('');
  const [output, setOutput] = useState('');
  const [scopeKey, setScopeKey] = useState('');

  const onAdd = (event: FormEvent) => {
    event.preventDefault();
    const from = options.inputs.find((o) => o.key === input);
    const to = options.outputs.find((o) => o.key === output);
    const scope = scopes.find((s) => s.key === scopeKey) ?? scopes[0];
    if (!from || !to || !scope) {
      setMessage('Choose an input field and an output field.');
      return;
    }
    apply(
      writeField(graph, scope.scope, from, to),
      `Added a mapping line from ${from.label} to ${to.label}.`,
    );
  };

  return (
    <section aria-label="Mapping canvas" className="flex flex-col gap-3">
      <p id={`${ids}-hint`} className="text-xs text-fg-muted">
        Inputs and context values on the left, then functions, then steps (variables, loops, guards,
        actions and grey read-only code), output fields on the right; each node shows its step
        number, and order-bound steps say so. Drag an input field onto an output field to add a
        mapping line. From the keyboard, use the step list and the forms below the canvas. Steps
        move only in scripts with no code and no calls the canvas can't check.
      </p>
      <div
        data-testid="mapping-canvas"
        aria-describedby={`${ids}-hint`}
        className="h-[560px] rounded-md border border-border bg-bg"
      >
        <ReactFlow
          nodes={nodes}
          edges={edges}
          nodeTypes={nodeTypes}
          nodesDraggable={false}
          nodesConnectable={editable}
          nodesFocusable={false}
          edgesFocusable={false}
          elementsSelectable={false}
          isValidConnection={(c) => canConnect(canvas, c.source, c.target)}
          onConnect={onConnect}
          // A node handler gives nodes pointer events, so drops and "Edit in code" reach them;
          // clicking a code node opens its code, like its button.
          onNodeClick={(_event, n: CardNode) => onEditNode(n.data.node)}
          fitView
          minZoom={0.1}
        >
          <Background />
          <Controls showInteractive={false} />
        </ReactFlow>
      </div>

      {editable && (
        <form
          aria-labelledby={`${ids}-add`}
          onSubmit={onAdd}
          className="flex flex-wrap items-end gap-3 text-sm"
        >
          <h3 id={`${ids}-add`} className="w-full font-semibold">
            Add a mapping line
          </h3>
          <label className="flex flex-col gap-1">
            Input field
            <select className={select} value={input} onChange={(e) => setInput(e.target.value)}>
              <option value="">Choose…</option>
              {options.inputs.map((o) => (
                <option key={o.key} value={o.key}>
                  {o.label}
                </option>
              ))}
            </select>
          </label>
          <label className="flex flex-col gap-1">
            Output field
            <select className={select} value={output} onChange={(e) => setOutput(e.target.value)}>
              <option value="">Choose…</option>
              {options.outputs.map((o) => (
                <option key={o.key} value={o.key}>
                  {o.label}
                </option>
              ))}
            </select>
          </label>
          <label className="flex flex-col gap-1">
            Where
            <select
              className={select}
              value={scopeKey}
              onChange={(e) => setScopeKey(e.target.value)}
            >
              {scopes.map((s) => (
                <option key={s.key} value={s.key}>
                  {s.label}
                </option>
              ))}
            </select>
          </label>
          <Button type="submit">Add mapping line</Button>
        </form>
      )}
      {editable && (
        <CanvasStepForm
          graph={graph}
          canvas={canvas}
          {...(grammars ? { grammars } : {})}
          codeLists={codeLists}
          onApply={apply}
        />
      )}

      <div className="flex flex-col gap-1 text-sm">
        <h3 id={`${ids}-steps`} className="font-semibold">
          Step order
        </h3>
        {canvas.movesOff && (
          <p id={`${ids}-moves-off`} className="text-xs text-fg-muted">
            {canvas.movesOff}
          </p>
        )}
        <ol ref={list} aria-labelledby={`${ids}-steps`} className="flex flex-col gap-1">
          {canvas.steps.map((s) => {
            const i = s.at.at(-1) as number;
            return (
              <li
                key={s.at.join('.')}
                data-at={s.at.join('.')}
                data-step={s.number}
                tabIndex={-1}
                style={{ paddingInlineStart: `${s.depth * 1.5}rem` }}
                className="flex flex-wrap items-center gap-2"
              >
                <span className="font-mono text-xs">
                  {s.number}. {s.text}
                </span>
                {s.order && <span className="text-xs font-semibold">Order-bound: {s.order}</span>}
                {s.codeLine !== undefined && (
                  <Button
                    variant="secondary"
                    className="px-2 py-0.5"
                    aria-label={`Edit step ${s.number} in code`}
                    onClick={() => editInCode(s.codeLine as number, s.at)}
                  >
                    Edit in code
                  </Button>
                )}
                {editable && (
                  <span className="flex gap-1">
                    {(
                      [
                        ['Up', 'Move', 'up', s.up, i - 1],
                        ['Down', 'Move', 'down', s.down, i + 1],
                        ['Remove', 'Remove', '', s.remove, i],
                      ] as const
                    ).map(([text, verb, where, offered, to]) => {
                      const name = `${verb} step ${s.number}${where ? ` ${where}` : ''}`;
                      const done =
                        verb === 'Move'
                          ? `Moved step ${s.number} ${where}.`
                          : `Removed step ${s.number}.`;
                      return (
                        <Button
                          key={text}
                          variant="secondary"
                          className="px-2 py-0.5"
                          aria-label={name}
                          {...(verb === 'Move' && canvas.movesOff
                            ? { 'aria-describedby': `${ids}-moves-off` }
                            : {})}
                          data-action={where || 'remove'}
                          disabled={!offered}
                          onClick={() => {
                            const at = [...s.at.slice(0, -1), to];
                            const result =
                              verb === 'Remove'
                                ? removeStep(graph, s.at)
                                : moveStep(graph, s.at, to);
                            if (apply(result, done))
                              follow.current = { at, action: where || 'remove' };
                          }}
                        >
                          {text}
                        </Button>
                      );
                    })}
                  </span>
                )}
              </li>
            );
          })}
        </ol>
      </div>
      <p role="status" className="text-sm">
        {message}
      </p>
    </section>
  );
}
