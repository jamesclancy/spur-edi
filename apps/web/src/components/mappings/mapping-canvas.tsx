'use client';
import '@xyflow/react/dist/style.css';
import type { EditResult, MappingGraph, StepPath } from '@spur/mapping-graph';
import { isEditFailure, moveStep, removeStep, resetPositions } from '@spur/mapping-graph';
import {
  Button,
  cn,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogRoot,
  DialogTitle,
  DialogTrigger,
  focusRing,
} from '@spur/ui';
import {
  Background,
  type Connection,
  Controls,
  type Edge,
  Handle,
  MarkerType,
  type Node,
  type NodeChange,
  type NodeProps,
  NodeToolbar,
  Position,
  ReactFlow,
  type XYPosition,
} from '@xyflow/react';
import {
  type DragEvent,
  type FocusEvent,
  type FormEvent,
  type KeyboardEvent,
  type PointerEvent,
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
  connectRequest,
  dropRequest,
  fieldOptions,
  graphToCanvas,
  NODE_HEIGHT,
  NODE_WIDTH,
  paneRequest,
  paneTarget,
  parseHandleData,
  scopeOptions,
} from '../../lib/mappings/canvas';
import {
  commandFor,
  edgeName,
  focusOrder,
  KIND_NAME,
  moveFocus,
  nodeName,
} from '../../lib/mappings/canvas-a11y';
import {
  type CodeListOption,
  lineSourceOptions,
  mappingLineRequest,
} from '../../lib/mappings/canvas-forms';
import {
  canResetLayout,
  GRID,
  LAYOUT_RESET_MESSAGE,
  layoutWarningOf,
  layoutWarningText,
  movedNodeMessage,
  moveNode,
  type Nudge,
  nudgeNode,
  nudgeOf,
} from '../../lib/mappings/canvas-layout';
import {
  blockedMessage,
  movedMessage,
  overMessage,
  type StepMoves,
  stepMoves,
} from '../../lib/mappings/canvas-moves';
import type { StudioGrammars } from '../../lib/mappings/docs';
import { lastStep } from '../../lib/mappings/filters';
import { graphRefs, HANDLE_MIME, type HandleNode } from '../../lib/mappings/handles';
import { CanvasHelp } from './canvas-help';
import { CanvasLoopForm } from './canvas-loop-form';
import { useFunctionPalette } from './canvas-palette';
import { CanvasPane, usePaneLayout } from './canvas-panes';
import { CanvasStepForm } from './canvas-step-form';
import { CanvasStepList, type Follow } from './canvas-step-list';
import { FilterEditor } from './filter-editor';
import { MoveToMenu } from './move-to-menu';
import { type DragOrigin, type DropState, useStepDrag } from './use-step-drag';
import { useWriteChoice } from './write-choice-dialog';

// Type aliases, not interfaces: React Flow node data must be assignable to Record<string, unknown>.
type CardData = {
  node: CanvasNode;
  editable: boolean;
  /** Chosen with Space as the map command's input or output field. */
  chosen?: 'input' | 'output';
  onDropField: (node: CanvasNode, event: DragEvent<HTMLElement>) => void;
  onEditInCode: (node: CanvasNode) => void;
  /** How the node shows while a step or a palette function is dragged (WP-921, WP-923). */
  drop?: DropState;
  /** Why the node refuses the palette function in hand (WP-923). */
  why?: string;
  /** The step grip and its "Move to" menu; editors only (WP-921 deliverable 2). */
  grip?: CardGrip;
  /** The "Move node" buttons: on the focused node, for editors (WP-924b deliverable 3). */
  onNudge?: (node: CanvasNode, direction: Nudge) => void;
};
type CardGrip = {
  menuOpen: boolean;
  /** Why the node's step cannot move, if it cannot. */
  blocked?: string;
  describedBy?: string;
  begin: (node: CanvasNode, event: PointerEvent<HTMLElement>) => void;
  onMenu: (node: CanvasNode, open: boolean) => void;
  onBlocked: (node: CanvasNode) => void;
  getMoves: (node: CanvasNode) => StepMoves;
  onChoose: (moves: StepMoves, to: number) => void;
  onHighlight: (moves: StepMoves, to: number) => void;
  takeClick: () => boolean;
};
type CardNode = Node<CardData, 'card'>;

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

const DROP_STYLE: Record<DropState, string> = {
  source: 'outline-2 outline-offset-2 outline-dashed outline-fg-muted',
  allowed: 'outline-2 outline-offset-2 outline-dashed outline-accent',
  over: 'outline-4 outline-offset-2 outline-accent',
  refused: 'opacity-40',
  'refused-over': 'opacity-40',
  dim: 'opacity-40',
};

const badge = 'rounded bg-muted px-1 font-semibold tabular-nums';

/** The "Move node" buttons in their visual order, each with its arrow. */
const NUDGES: ReadonlyArray<{ direction: Nudge; arrow: string }> = [
  { direction: 'left', arrow: '←' },
  { direction: 'up', arrow: '↑' },
  { direction: 'down', arrow: '↓' },
  { direction: 'right', arrow: '→' },
];

/**
 * The single-pointer and keyboard alternative to dragging a node (WP-924b deliverable 3, WCAG
 * 2.5.7): four buttons that move it one grid step, the same as Shift and an arrow key.
 */
function MoveNode({ node, onNudge }: { node: CanvasNode; onNudge: CardData['onNudge'] }) {
  // A node toolbar is drawn beside the node but not scaled with the canvas's zoom, so the buttons
  // keep their 24 px target size (WCAG 2.5.8) however far the canvas is zoomed out.
  return (
    <NodeToolbar isVisible position={Position.Bottom} offset={4}>
      {/* biome-ignore lint/a11y/useSemanticElements: a fieldset is for form fields; this groups buttons */}
      <span
        role="group"
        aria-label="Move node"
        className="nodrag nopan flex gap-1 rounded-md border border-border bg-surface p-1 shadow-sm"
      >
        {NUDGES.map(({ direction, arrow }) => (
          <button
            key={direction}
            type="button"
            aria-label={`Move node ${direction}`}
            title={`Move node ${direction}`}
            onClick={(e) => {
              // The node's own click does other things (code nodes open their code).
              e.stopPropagation();
              onNudge?.(node, direction);
            }}
            className={cn(
              'nodrag nopan inline-flex min-h-6 min-w-6 items-center justify-center rounded border border-border text-sm leading-none text-fg',
              focusRing,
            )}
          >
            <span aria-hidden="true">{arrow}</span>
          </button>
        ))}
      </span>
    </NodeToolbar>
  );
}

function Card({ data }: NodeProps<CardNode>) {
  const { node, editable, chosen, onDropField, onEditInCode, drop, why, grip, onNudge } = data;
  const accepts = editable && droppable(node);
  return (
    <article
      data-testid="canvas-node"
      data-kind={node.kind}
      data-step={node.step}
      data-label={node.label}
      data-chosen={chosen}
      data-drop-at={node.at.join('.')}
      data-drop={drop === 'refused-over' ? 'refused' : drop}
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
        chosen && 'outline-2 outline-offset-2 outline-accent',
        drop && DROP_STYLE[drop],
      )}
    >
      {node.kind !== 'read' && (
        <Handle type="target" position={Position.Left} isConnectable={accepts} />
      )}
      <span className="flex items-center gap-1">
        {grip ? (
          <MoveToMenu
            open={grip.menuOpen}
            onOpenChange={(open) => grip.onMenu(node, open)}
            getMoves={() => grip.getMoves(node)}
            {...(grip.blocked === undefined ? {} : { blocked: grip.blocked })}
            {...(grip.describedBy ? { describedBy: grip.describedBy } : {})}
            onBlocked={() => grip.onBlocked(node)}
            onChoose={grip.onChoose}
            onHighlight={grip.onHighlight}
            takeClick={grip.takeClick}
          >
            {/* The step grip (WP-921): drag it, or click it for "Move to". Out of the tab order:
                the node is the tab stop, and T opens the same menu from it. */}
            <button
              type="button"
              tabIndex={-1}
              aria-label={`Move step ${node.step}`}
              onPointerDown={(e) => grip.begin(node, e)}
              className={cn(badge, 'nodrag nopan cursor-grab touch-none text-fg', focusRing)}
            >
              {node.step}
            </button>
          </MoveToMenu>
        ) : (
          <span className={badge}>{node.step}</span>
        )}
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
      {chosen && <span className="font-semibold">Chosen as the {chosen} field</span>}
      {why && <span className="font-semibold">Cannot take it: {why}</span>}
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
      {onNudge && <MoveNode node={node} onNudge={onNudge} />}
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
   * Opens the Code tab at a code node's line (the studio's tabs, WP-835). Without it the canvas
   * says which line to open.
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
 *
 * WP-836: the nodes are one roving tab stop named by kind, path and step; the canvas answers the
 * shortcuts of canvas-a11y.ts (listed in its help dialog), and the status line announces edits.
 *
 * WP-924b: editors drag nodes by their body, or move the focused node with its "Move node"
 * buttons or Shift and an arrow key; each drop, nudge and Reset layout is one edit that prints
 * only the script's layout block (canvas-layout.ts). A block that cannot be used shows a warning
 * above the canvas. Viewers see the stored layout and cannot move nodes.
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
  const [helpOpen, setHelpOpen] = useState(false);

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

  // After an edit from the step list, focus follows the step there (canvas-step-list.tsx).
  const follow = useRef<Follow | null>(null);
  const section = useRef<HTMLElement>(null);
  // WP-922: every write of a field asks first when the field is already mapped.
  const writes = useWriteChoice(graph, apply, setMessage);
  const { write } = writes;
  /** The node wrapper of an output field, found again after an edit renumbers the nodes. */
  const nodeEl = useCallback(
    (node: CanvasNode | undefined) => () =>
      Array.from(
        section.current?.querySelectorAll<HTMLElement>('[data-testid="canvas-node"]') ?? [],
      )
        .find((el) => el.dataset.label === node?.label && el.dataset.dropAt === node?.at.join('.'))
        ?.closest<HTMLElement>('.react-flow__node') ?? null,
    [],
  );

  const onDropField = useCallback(
    (target: CanvasNode, event: DragEvent<HTMLElement>) => {
      event.preventDefault();
      const data = parseHandleData(event.dataTransfer.getData(HANDLE_MIME));
      if (data?.side !== 'from' || data.field === undefined) {
        setMessage('Drop an input field on an output field.');
        return;
      }
      const from = { path: data.path, field: data.field };
      write(dropRequest(graph, target, from), {
        done: `Added a mapping line from ${from.path} · ${from.field} to ${target.label}.`,
        source: `${from.path} · ${from.field}`,
        returnFocus: nodeEl(target),
      });
    },
    [graph, write, nodeEl],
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

  const options = useMemo(() => fieldOptions(canvas, grammars), [canvas, grammars]);
  const sources = useMemo(() => lineSourceOptions(graph), [graph]);
  const scopes = useMemo(() => scopeOptions(canvas), [canvas]);
  const [input, setInput] = useState('');
  const [output, setOutput] = useState('');
  const [filter, setFilter] = useState('');
  const [scopeKey, setScopeKey] = useState('');

  // Keyboard (WP-836): one node is in the tab order (a roving tab stop), the arrow keys move it in
  // step order, and after an edit focus goes to the moved step or to the node in the removed
  // one's place (WCAG 2.4.3).
  const flow = useRef<HTMLDivElement>(null);
  const order = useMemo(() => focusOrder(canvas.nodes), [canvas]);
  const [active, setActive] = useState<string | null>(null);
  const current = active !== null && order.includes(active) ? active : (order[0] ?? null);
  const wanted = useRef<{ id?: string; at?: string; index?: number } | null>(null);
  useEffect(() => {
    const want = wanted.current;
    if (!want) return;
    const byAt = canvas.nodes.find((n) => n.at.join('.') === want.at)?.id;
    const byIndex =
      want.index === undefined ? undefined : order[Math.min(want.index, order.length - 1)];
    const id =
      (want.id !== undefined && order.includes(want.id) ? want.id : undefined) ?? byAt ?? byIndex;
    if (id === undefined) {
      wanted.current = null;
      return;
    }
    if (id !== current) {
      setActive(id);
      return;
    }
    wanted.current = null;
    const el = flow.current?.querySelector<HTMLElement>(`.react-flow__node[data-id="${id}"]`);
    // React Flow gives the node its tabindex from its store a render later; until then the node
    // takes focus through tabindex -1, which React Flow then replaces with 0.
    if (el && !el.hasAttribute('tabindex')) el.tabIndex = -1;
    el?.focus();
  });

  // WP-923: the function palette, dragged onto edges and output fields, or placed with Insert….
  const focusNode = useCallback((id: string) => {
    wanted.current = { id };
    setActive(id);
  }, []);
  const palette = useFunctionPalette({
    graph,
    canvas,
    codeLists,
    editable,
    apply,
    write,
    announce: setMessage,
    focusNode,
    nodeEl,
  });
  const { stateOf: paletteState, reasonOf: paletteWhy } = palette;

  // WP-921: dragging a step by its grip on the canvas or in the step list, and "Move to".
  const moveTo = useCallback(
    (moves: StepMoves, to: number, origin: DragOrigin) => {
      const result = moveStep(graph, moves.at, to);
      const done = isEditFailure(result) ? '' : movedMessage(moves, result, to);
      if (!apply(result, done)) return;
      const at = [...moves.at.slice(0, -1), to];
      if (origin === 'canvas') wanted.current = { at: at.join('.') };
      else follow.current = { at, action: 'move-to' };
    },
    [graph, apply],
  );
  const drag = useStepDrag({ graph, canvas, announce: setMessage, onMove: moveTo });
  const highlight = useCallback(
    (moves: StepMoves, to: number) => setMessage(overMessage(moves, to)),
    [],
  );
  /** Why each step that cannot move cannot: moves off, else the library's nearest reason. */
  const blocked = useMemo(() => {
    const why = new Map<string, string>();
    for (const s of canvas.steps) {
      if (canvas.movesOff) why.set(s.at.join('.'), canvas.movesOff);
      // A step with no place has no neighbour it may swap with: Up and Down are off too.
      else if (!s.up && !s.down) {
        why.set(s.at.join('.'), stepMoves(graph, canvas, s.at).blocked ?? '');
      }
    }
    return why;
  }, [graph, canvas]);
  const [menuNode, setMenuNode] = useState<string | null>(null);
  const announceBlocked = useCallback(
    (at: StepPath) => setMessage(blockedMessage(stepMoves(graph, canvas, at))),
    [graph, canvas],
  );
  const gripOf = useCallback(
    (node: CanvasNode): CardGrip => {
      const why = blocked.get(node.at.join('.'));
      return {
        menuOpen: menuNode === node.id,
        ...(why === undefined ? {} : { blocked: why }),
        ...(why !== undefined && canvas.movesOff ? { describedBy: `${ids}-moves-off` } : {}),
        begin: (n, e) => drag.begin(n.at, 'canvas', e),
        onMenu: (n, open) => setMenuNode(open ? n.id : null),
        onBlocked: (n) => announceBlocked(n.at),
        getMoves: (n) => stepMoves(graph, canvas, n.at),
        onChoose: (moves, to) => {
          setMenuNode(null);
          moveTo(moves, to, 'canvas');
        },
        onHighlight: highlight,
        takeClick: drag.takeClick,
      };
    },
    [blocked, menuNode, canvas, graph, ids, drag, announceBlocked, moveTo, highlight],
  );

  // WP-924b: moving nodes. A drag moves the node on screen only (`dragged`); its drop, a nudge
  // and Reset layout are one edit each through `apply`, so they print only the layout block.
  const [dragged, setDragged] = useState<{ id: string; position: XYPosition } | null>(null);
  const applyMove = useCallback(
    (node: CanvasNode, result: EditResult): boolean =>
      apply(
        result,
        isEditFailure(result) ? '' : movedNodeMessage(node, result.positionsDropped ?? 0),
      ),
    [apply],
  );
  const nudge = useCallback(
    (node: CanvasNode, direction: Nudge) => {
      applyMove(node, nudgeNode(graph, canvas, node.id, direction));
    },
    [graph, canvas, applyMove],
  );
  const onNodesChange = useCallback((changes: Iterable<NodeChange<CardNode>>) => {
    for (const c of changes) {
      if (c.type === 'position' && c.dragging && c.position) {
        setDragged({ id: c.id, position: c.position });
      }
    }
  }, []);
  const onNodeDragStop = useCallback(
    (_event: unknown, dropped: CardNode) => {
      setDragged(null);
      const node = canvas.nodes.find((n) => n.id === dropped.id);
      if (!node) return;
      setActive(node.id);
      const { x, y } = dropped.position;
      if (x === node.position.x && y === node.position.y) return;
      applyMove(node, moveNode(graph, canvas, node.id, { x, y }));
    },
    [graph, canvas, applyMove],
  );
  const warning = layoutWarningOf(graph);
  const warningText = warning === undefined ? undefined : layoutWarningText(warning);
  // The warning is announced once, when the canvas first shows it (deliverable 5).
  const announcedWarning = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (warningText !== undefined && announcedWarning.current !== warningText) {
      setMessage(warningText);
    }
    announcedWarning.current = warningText;
  }, [warningText]);
  const [resetOpen, setResetOpen] = useState(false);
  const resetLayout = () => {
    setResetOpen(false);
    apply(resetPositions(graph), LAYOUT_RESET_MESSAGE);
  };

  const nodes = useMemo(
    (): CardNode[] =>
      canvas.nodes.map((node) => {
        const pick = node.kind === 'read' ? 'input' : 'output';
        const key =
          node.address?.field === undefined ? null : `${node.address.path} · ${node.address.field}`;
        const isChosen = key !== null && (pick === 'input' ? key === input : key === output);
        return {
          id: node.id,
          type: 'card',
          position: dragged?.id === node.id ? dragged.position : node.position,
          initialWidth: NODE_WIDTH,
          initialHeight: NODE_HEIGHT,
          ariaLabel: nodeName(node),
          focusable: node.id === current,
          domAttributes: { 'aria-describedby': `${ids}-keys` },
          data: {
            node,
            editable,
            ...(isChosen && (node.kind === 'read' || node.kind === 'target')
              ? { chosen: pick }
              : {}),
            onDropField,
            onEditInCode: onEditNode,
            ...((drag.stateOf(node.at) ?? paletteState(node))
              ? { drop: drag.stateOf(node.at) ?? paletteState(node) }
              : {}),
            ...(paletteWhy(node) ? { why: paletteWhy(node) } : {}),
            ...(editable ? { grip: gripOf(node) } : {}),
            ...(editable && node.id === current ? { onNudge: nudge } : {}),
          },
        };
      }),
    [
      canvas,
      editable,
      onDropField,
      onEditNode,
      current,
      ids,
      input,
      output,
      drag,
      gripOf,
      paletteState,
      paletteWhy,
      dragged,
      nudge,
    ],
  );
  const edges = useMemo(
    (): Edge[] =>
      canvas.edges.map((e) => ({
        ...e,
        ariaLabel: edgeName(e, canvas.nodes),
        markerEnd: { type: MarkerType.ArrowClosed },
      })),
    [canvas],
  );

  const onConnect = (c: Connection) => {
    const target = canvas.nodes.find((n) => n.id === c.target);
    write(connectRequest(graph, canvas, c.source, c.target), {
      done: `Added a mapping line to ${target?.label}.`,
      source: canvas.nodes.find((n) => n.id === c.source)?.label ?? 'the input field',
      returnFocus: nodeEl(target),
    });
  };

  /** `back`: where focus returns after a dialog (the node M was pressed on); else the form. */
  const addLine = (back?: () => HTMLElement | null) => {
    const scope = scopes.find((s) => s.key === scopeKey) ?? scopes[0];
    const from =
      options.inputs.find((o) => o.key === input)?.label ??
      [...sources.variables, ...sources.context].find((o) => o.value === input)?.label;
    const to = options.outputs.find((o) => o.key === output)?.label;
    const control = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    write(
      mappingLineRequest(graph, canvas, grammars, {
        input,
        output,
        scope: scope?.scope ?? [],
        filter,
      }),
      {
        done: `Added a mapping line from ${from ?? input} to ${to ?? output}.`,
        source: from ?? input,
        returnFocus: back ?? (() => (control?.isConnected ? control : null)),
      },
    );
  };
  const onAdd = (event: FormEvent) => {
    event.preventDefault();
    addLine();
  };

  // WP-854: the grammar panes beside the canvas. Selecting a field chooses it for the map command
  // and the form, as Space does on a node; an input field dropped on an output pane field writes
  // through `write`, like a drop on a canvas node.
  const refs = useMemo(() => graphRefs(graph), [graph]);
  const [filterPath, setFilterPath] = useState<string | null>(null);
  const area = useRef<HTMLDivElement>(null);
  const layout = usePaneLayout(area);
  /** The segment path the "Only where" filter was applied to from the filter editor. */
  const [filterOn, setFilterOn] = useState<string | null>(null);
  const onPaneSelect = (node: HandleNode) => {
    if (!editable) return;
    if (node.side === 'from') setFilterPath(node.path);
    if (node.field === undefined) return;
    const key = `${node.path} · ${node.field}`;
    if (node.side === 'from') {
      setInput(key);
      // A field of the segment the filter was set for keeps it; any other field clears it.
      if (filterOn === node.path && filter !== '') {
        setMessage(`Chose ${key} as the input field, only where ${filter}.`);
      } else {
        setFilter('');
        setFilterOn(null);
        setMessage(`Chose ${key} as the input field.`);
      }
    } else {
      // M writes where a drop on this field would: its loop, when only a loop sets it.
      const target = paneTarget(canvas, { path: node.path, field: node.field });
      setOutput(key);
      setScopeKey(
        target.kind === 'node'
          ? target.node.scope.join('.')
          : target.kind === 'write'
            ? target.scope.join('.')
            : '',
      );
      setMessage(`Chose ${key} as the output field. Press M to map.`);
    }
  };
  /** M in a pane: the map command, refused when the pane cannot tell which step to join. */
  const onPaneMap = (el: HTMLElement) => {
    const to = options.outputs.find((o) => o.key === output);
    const target = to && paneTarget(canvas, to);
    if (target?.kind === 'ambiguous') {
      setMessage(`Not changed: ${target.why}.`);
      return;
    }
    addLine(() => (el.isConnected ? el : null));
  };
  const onPaneDrop = (node: HandleNode, raw: string, el: HTMLElement) => {
    const data = parseHandleData(raw);
    if (data?.side !== 'from' || data.field === undefined || node.field === undefined) {
      setMessage('Drop an input field on an output field.');
      return;
    }
    const from = { path: data.path, field: data.field };
    const to = { path: node.path, field: node.field };
    write(paneRequest(graph, canvas, from, to), {
      done: `Added a mapping line from ${from.path} · ${from.field} to ${to.path} · ${to.field}.`,
      source: `${from.path} · ${from.field}`,
      returnFocus: () => (el.isConnected ? el : null),
    });
  };
  const onFilter = (path: string) => {
    const f = lastStep(path)?.filters[0];
    if (f?.op !== '=') {
      setMessage('A mapping line filter must be a field equal to a value.');
      return;
    }
    setFilter(`${f.field}=${f.value}`);
    setFilterOn(filterPath);
    setMessage(`Filter ${f.field}=${f.value} set for the next mapping line.`);
  };
  const panes = grammars
    ? {
        input: (
          <CanvasPane
            side="from"
            grammar={grammars.from}
            label="Input grammar"
            refs={refs}
            editable={editable}
            narrow={layout === 'narrow'}
            onSelect={onPaneSelect}
            onMap={onPaneMap}
          >
            {editable && grammars.from && (
              <section aria-labelledby={`${ids}-filter-pane`} className="mt-3 flex flex-col gap-1">
                <h4 id={`${ids}-filter-pane`} className="text-sm font-medium">
                  Filter
                </h4>
                {filterPath === null ? (
                  <p className="text-xs text-fg-muted">
                    Select an input segment or field to filter it.
                  </p>
                ) : (
                  <FilterEditor grammar={grammars.from} path={filterPath} onApply={onFilter} />
                )}
              </section>
            )}
          </CanvasPane>
        ),
        output: (
          <CanvasPane
            side="to"
            grammar={grammars.to}
            label="Output grammar"
            refs={refs}
            editable={editable}
            narrow={layout === 'narrow'}
            onSelect={onPaneSelect}
            onDropHandle={onPaneDrop}
            onMap={onPaneMap}
          />
        ),
      }
    : null;

  /** Space on a node: an input field node becomes the input, an output field node the output. */
  const choose = (node: CanvasNode) => {
    if (!editable) {
      setMessage('The canvas is read-only.');
      return;
    }
    const field = node.address?.field;
    if (field === undefined || (node.kind !== 'read' && node.kind !== 'target')) {
      setMessage('Only input field and output field nodes can be chosen.');
      return;
    }
    const key = `${node.address?.path} · ${field}`;
    if (node.kind === 'read') {
      setInput(key);
      setFilter('');
      setMessage(`Chose ${key} as the input field.`);
    } else {
      setOutput(key);
      setScopeKey(node.scope.join('.'));
      setMessage(`Chose ${key} as the output field. Press M to map.`);
    }
  };

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    // Keys in a step's "Move to" menu are the menu's (it renders in a portal inside the node).
    if ((event.target as HTMLElement).closest('[role="menu"]')) return;
    const command = commandFor(event);
    if (command === null) return;
    if (command === 'help') {
      event.preventDefault();
      setHelpOpen(true);
      return;
    }
    if (command === 'map') {
      if (!editable) return;
      event.preventDefault();
      const on = canvas.nodes.find((n) => n.id === (event.target as HTMLElement).dataset.id);
      addLine(on && nodeEl(on));
      return;
    }
    const el = event.target as HTMLElement;
    if (!el.classList.contains('react-flow__node')) return;
    const node = canvas.nodes.find((n) => n.id === el.dataset.id);
    if (!node) return;
    event.preventDefault();
    const at = node.at;
    switch (command) {
      case 'next':
      case 'previous':
      case 'first':
      case 'last': {
        const to = moveFocus(order, node.id, command);
        if (to !== undefined) wanted.current = { id: to };
        setActive(to ?? null);
        return;
      }
      case 'open':
        if (palette.choose(node)) return;
        if (node.code) onEditNode(node);
        else section.current?.querySelector<HTMLElement>(`li[data-at="${at.join('.')}"]`)?.focus();
        return;
      case 'moveTo':
        if (!editable) return;
        if (blocked.has(at.join('.'))) announceBlocked(at);
        else setMenuNode(node.id);
        return;
      case 'select':
        choose(node);
        return;
      case 'nudge': {
        if (!editable) {
          setMessage('The canvas is read-only.');
          return;
        }
        const direction = nudgeOf(event.key);
        if (direction) nudge(node, direction);
        return;
      }
      case 'remove':
        if (!editable) return;
        if (apply(removeStep(graph, at), `Removed step ${node.step}.`)) {
          wanted.current = { index: order.indexOf(node.id) };
        }
        return;
      case 'up':
      case 'down': {
        if (!editable) return;
        const i = at.at(-1) as number;
        const to = [...at.slice(0, -1), command === 'up' ? i - 1 : i + 1];
        if (
          apply(moveStep(graph, at, to.at(-1) as number), `Moved step ${node.step} ${command}.`)
        ) {
          wanted.current = { at: to.join('.') };
        }
        return;
      }
    }
  };
  const onFocus = (event: FocusEvent<HTMLDivElement>) => {
    const el = event.target as HTMLElement;
    if (el.classList.contains('react-flow__node') && el.dataset.id) setActive(el.dataset.id);
  };

  return (
    <section ref={section} aria-label="Mapping canvas" className="flex flex-col gap-3">
      <p id={`${ids}-hint`} className="text-xs text-fg-muted">
        Inputs and context values on the left, then functions, then steps (variables, loops, guards,
        actions and grey read-only code), output fields on the right; each node shows its step
        number, and order-bound steps say so. Drag an input field onto an output field to add a
        mapping line. From the keyboard, Tab to the canvas and move between nodes in step order with
        the arrow keys, or use the step list and the forms below the canvas. Steps move only in
        scripts with no code and no calls the canvas can't check.
        {editable &&
          grammars &&
          ' Drag a field from the input grammar pane onto an output field on the canvas or in the output grammar pane, or select a field in each pane and press M.'}
        {editable &&
          ' Drag a node, or use its "Move node" buttons or Shift and an arrow key, to tidy the layout; positions are saved in the script.'}
      </p>
      <p id={`${ids}-keys`} className="sr-only">
        {editable
          ? 'Arrow keys: next or previous node. Enter: open. Space: choose the field. M: map. Delete: remove. Alt and arrow: move the step. Shift and arrow: move the node. Question mark: all shortcuts.'
          : 'Arrow keys: next or previous node. Enter: open. Question mark: all shortcuts.'}
      </p>
      <div className="flex flex-wrap items-center gap-2">
        <CanvasHelp open={helpOpen} onOpenChange={setHelpOpen} editable={editable} />
        {editable && (
          <DialogRoot open={resetOpen} onOpenChange={setResetOpen}>
            <DialogTrigger asChild>
              <Button variant="secondary" className="px-2 py-0.5" disabled={!canResetLayout(graph)}>
                Reset layout
              </Button>
            </DialogTrigger>
            <DialogContent className="max-w-md">
              <DialogTitle className="text-lg font-semibold">Reset the layout?</DialogTitle>
              <DialogDescription className="mt-1 text-sm">
                Every node goes back to the computed layout, and the layout comment is removed from
                the script. This is a change to the draft: save it to keep it.
              </DialogDescription>
              <div className="mt-4 flex justify-end gap-2">
                <DialogClose asChild>
                  <Button variant="secondary">Cancel</Button>
                </DialogClose>
                <Button onClick={resetLayout}>Reset</Button>
              </div>
            </DialogContent>
          </DialogRoot>
        )}
      </div>
      {warningText !== undefined && (
        <div
          role="note"
          aria-labelledby={`${ids}-layout-warning`}
          className="rounded-md border border-danger bg-surface px-3 py-2 text-sm text-fg"
        >
          <h3 id={`${ids}-layout-warning`} className="font-semibold">
            Saved layout ignored
          </h3>
          <p>{warningText}</p>
        </div>
      )}
      {palette.palette}
      {/* WP-854: the panes beside the canvas when the area is wide, else below it (in that order). */}
      <div
        ref={area}
        className={cn(
          'grid gap-3',
          panes && layout === 'beside' && 'grid-cols-[14rem_minmax(0,1fr)_14rem]',
          panes && layout === 'below' && 'grid-cols-2',
        )}
      >
        {layout === 'beside' && panes?.input}
        {/* Key presses bubble here from the focused node (WP-836): the node is the control. */}
        {/* biome-ignore lint/a11y/noStaticElementInteractions: the nodes inside are the focusable controls */}
        <div
          ref={flow}
          data-testid="mapping-canvas"
          aria-describedby={`${ids}-hint`}
          onKeyDown={onKeyDown}
          onFocus={onFocus}
          className={cn(
            'h-[560px] rounded-md border border-border bg-bg',
            panes && layout === 'below' && 'col-span-2',
          )}
        >
          <ReactFlow
            nodes={nodes}
            edges={edges}
            nodeTypes={nodeTypes}
            // WP-924b: editors drag nodes by their body; the step grip, handles and buttons are
            // `nodrag`, so a drag never starts from them.
            nodesDraggable={editable}
            snapToGrid
            snapGrid={[GRID, GRID]}
            onNodesChange={onNodesChange}
            onNodeDragStart={() => setMenuNode(null)}
            onNodeDragStop={onNodeDragStop}
            nodesConnectable={editable}
            nodesFocusable
            edgesFocusable={false}
            elementsSelectable={false}
            // The canvas's own keys (canvas-a11y.ts) replace React Flow's: no Space panning, no
            // Backspace deleting, no arrow keys moving a node's position.
            disableKeyboardA11y
            deleteKeyCode={null}
            panActivationKeyCode={null}
            selectionKeyCode={null}
            multiSelectionKeyCode={null}
            isValidConnection={(c) => canConnect(canvas, c.source, c.target)}
            onConnect={onConnect}
            // A node handler gives nodes pointer events, so drops and "Edit in code" reach them;
            // clicking a code node opens its code, like its button.
            onNodeClick={(_event, n: CardNode) => {
              // The clicked node takes the "Move node" buttons (WP-924b, single pointer).
              setActive(n.id);
              if (!palette.choose(n.data.node)) onEditNode(n.data.node);
            }}
            fitView
            minZoom={0.1}
          >
            <Background />
            <Controls showInteractive={false} />
            {palette.zones}
          </ReactFlow>
        </div>
        {layout === 'beside' && panes?.output}
        {layout !== 'beside' && panes?.input}
        {layout !== 'beside' && panes?.output}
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
              {sources.variables.length > 0 && (
                <optgroup label="Variables">
                  {sources.variables.map((o) => (
                    <option key={o.value} value={o.value}>
                      {o.label}
                    </option>
                  ))}
                </optgroup>
              )}
              <optgroup label="Context values">
                {sources.context.map((o) => (
                  <option key={o.value} value={o.value}>
                    {o.label}
                  </option>
                ))}
              </optgroup>
            </select>
          </label>
          <span className="flex flex-col gap-1">
            <label htmlFor={`${ids}-filter`}>Only where (optional)</label>
            <input
              id={`${ids}-filter`}
              className={select}
              value={filter}
              aria-describedby={`${ids}-filter-hint`}
              onChange={(e) => setFilter(e.target.value)}
            />
            <span id={`${ids}-filter-hint`} className="text-xs text-fg-muted">
              A qualifier of the input field's segment, such as C186.6063=21.
            </span>
          </span>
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
        <CanvasLoopForm
          graph={graph}
          canvas={canvas}
          {...(grammars ? { grammars } : {})}
          onApply={apply}
        />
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

      <CanvasStepList
        graph={graph}
        canvas={canvas}
        editable={editable}
        ids={ids}
        apply={apply}
        editInCode={editInCode}
        drag={drag}
        blocked={blocked}
        announce={setMessage}
        onMoveTo={moveTo}
        onHighlight={highlight}
        follow={follow}
      />
      {writes.dialog}
      {palette.form}
      <p role="status" className="text-sm">
        {message}
      </p>
    </section>
  );
}
