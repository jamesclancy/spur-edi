// Movable nodes on the visual canvas (WP-924b, REQ-WEB-025, Q-1170): a drag's drop or a nudge
// sets one node's position through the graph library's `setPositions`, with every node key of the
// canvas in step order (Q-1211), so the printer rewrites only the script's layout block. The grid
// a drag snaps to and a nudge steps by, the status line's words and the layout warning's words.
// Pure data; components/mappings/mapping-canvas.tsx wires it to React Flow and the keyboard.
import { type EditResult, type MappingGraph, type Point, setPositions } from '@spur/mapping-graph';
import type { Canvas, CanvasNode } from './canvas';
import { nodeName } from './canvas-a11y';

/** The grid, in canvas pixels, a dragged node snaps to and a nudge moves a node by. */
export const GRID = 16;

export type Nudge = 'left' | 'right' | 'up' | 'down';

const STEP: Record<Nudge, Point> = {
  left: { x: -GRID, y: 0 },
  right: { x: GRID, y: 0 },
  up: { x: 0, y: -GRID },
  down: { x: 0, y: GRID },
};

/** The nudge an arrow key stands for (with Shift, `commandFor`'s `nudge`), else null. */
export function nudgeOf(key: string): Nudge | null {
  switch (key) {
    case 'ArrowLeft':
      return 'left';
    case 'ArrowRight':
      return 'right';
    case 'ArrowUp':
      return 'up';
    case 'ArrowDown':
      return 'down';
    default:
      return null;
  }
}

/** The graph with node `id` at `to`; every other node keeps its stored position, if any. */
export function moveNode(graph: MappingGraph, canvas: Canvas, id: string, to: Point): EditResult {
  const node = canvas.nodes.find((n) => n.id === id);
  if (!node) return { kind: 'failure', reason: 'That node is no longer on the canvas' };
  return setPositions(
    graph,
    { [node.key]: to },
    canvas.nodes.map((n) => n.key),
  );
}

/** The graph with node `id` one grid step from where the canvas shows it. */
export function nudgeNode(
  graph: MappingGraph,
  canvas: Canvas,
  id: string,
  direction: Nudge,
): EditResult {
  const node = canvas.nodes.find((n) => n.id === id);
  if (!node) return { kind: 'failure', reason: 'That node is no longer on the canvas' };
  const step = STEP[direction];
  return moveNode(graph, canvas, id, {
    x: node.position.x + step.x,
    y: node.position.y + step.y,
  });
}

/**
 * Whether Reset layout has something to remove: stored positions, or, before any move, a block
 * that is ignored. After a move or a reset `positions` holds what the printer writes.
 */
export function canResetLayout(graph: MappingGraph): boolean {
  if (graph.positions !== undefined) return Object.keys(graph.positions).length > 0;
  return graph.layoutWarning !== undefined || graph.layout?.block !== undefined;
}

/** The status line after a drag or a nudge settles (deliverable 5). */
export function movedNodeMessage(node: CanvasNode, dropped = 0): string {
  const moved = `Moved node ${nodeName(node)}`;
  return dropped > 0
    ? `${moved}. ${dropped} node positions were dropped to keep the layout under 64 KiB.`
    : moved;
}

/** The status line after Reset layout. */
export const LAYOUT_RESET_MESSAGE = 'Layout reset';

/**
 * A layout comment that is not at the end of the script, or a second one, stays until the user
 * removes it: a move or a reset never deletes text the user wrote outside the block (Q-1212,
 * decided 2027-01-01). Matched on the graph library's warning (packages/mapping-graph layout.ts).
 */
const EXTRA_COMMENT = /more than one spur-layout comment|spur-layout comment must be at the end/;

/**
 * The warning to show for a graph: the parser's, until a move or a reset replaces the block. An
 * extra layout comment stays after either, so its warning stays too.
 */
export function layoutWarningOf(graph: MappingGraph): string | undefined {
  const warning = graph.layoutWarning;
  if (warning === undefined) return undefined;
  return graph.positions === undefined || EXTRA_COMMENT.test(warning) ? warning : undefined;
}

/** The notice above the canvas when the script's layout block is ignored (deliverable 4). */
export function layoutWarningText(warning: string): string {
  // The library's reasons may end with ", so it is ignored"; the sentence already says so.
  const why = warning.replace(/,? so (it|the layout) is ignored$/, '');
  const head = `The saved layout is ignored: ${why}. The canvas shows the computed layout.`;
  return EXTRA_COMMENT.test(warning)
    ? `${head} Remove the extra spur-layout comment in the Code tab: a node move or Reset layout never removes it.`
    : `${head} The next node move or Reset layout rewrites it.`;
}
