// Keyboard use and accessible names of the visual canvas (WP-836, REQ-WEB-015, REQ-WEB-007):
// the screen-reader names of nodes and edges (kind, path and step number), the order focus moves
// through the nodes (step order), and the shortcuts the canvas answers, which its help dialog
// lists. Pure data; components/mappings/mapping-canvas.tsx only wires it to the DOM.
import type { CanvasEdge, CanvasKind, CanvasNode } from './canvas';

/** What each node kind is called, on the node and in its name. */
export const KIND_NAME: Record<CanvasKind, string> = {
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

/** The path a node stands for: `BGM · 1004` for a field, `SG25` for a node, else its label. */
const pathOf = (node: CanvasNode): string => {
  const a = node.address;
  if (!a) return node.label;
  return a.field === undefined ? a.path : `${a.path} · ${a.field}`;
};

/**
 * The screen-reader name of a node (AC3): its step number, kind and path, then the loop it is in
 * and what makes it order-bound. `Step 2, read: BGM · 1004`;
 * `Step 9, output field: lines/line · item, in for each SG25`.
 */
export function nodeName(node: CanvasNode): string {
  const parts = [`Step ${node.step}, ${KIND_NAME[node.kind]}: ${pathOf(node)}`];
  if (node.loop !== undefined && node.kind !== 'loop') parts.push(`in ${node.loop}`);
  if (node.order) parts.push(`order-bound (${node.order})`);
  return parts.join(', ');
}

/** The name of an edge: which node feeds which, each by step, kind and path. */
export function edgeName(edge: CanvasEdge, nodes: readonly CanvasNode[]): string {
  const short = (id: string) => {
    const n = nodes.find((x) => x.id === id);
    return n ? `step ${n.step} ${KIND_NAME[n.kind]} ${pathOf(n)}` : 'a node';
  };
  return `From ${short(edge.source)} to ${short(edge.target)}`;
}

/** Node ids in the order focus moves through them: step order, then the canvas's own order. */
export function focusOrder(nodes: readonly CanvasNode[]): string[] {
  return nodes
    .map((n, i) => ({ n, i }))
    .sort((a, b) => a.n.step - b.n.step || a.i - b.i)
    .map(({ n }) => n.id);
}

export type CanvasCommand =
  | 'next'
  | 'previous'
  | 'first'
  | 'last'
  | 'open'
  | 'select'
  | 'map'
  | 'remove'
  | 'up'
  | 'down'
  | 'moveTo'
  | 'nudge'
  | 'help';

/** The shortcuts the help dialog lists, in its order (deliverable 1). */
export const SHORTCUTS: ReadonlyArray<{ keys: string; command: CanvasCommand; does: string }> = [
  { keys: 'Down or Right arrow', command: 'next', does: 'Next node in step order' },
  { keys: 'Up or Left arrow', command: 'previous', does: 'Previous node in step order' },
  { keys: 'Home', command: 'first', does: 'First node' },
  { keys: 'End', command: 'last', does: 'Last node' },
  // SPEC-Q-1111: a node has no edit form; Enter opens its step's row (or the Code tab).
  {
    keys: 'Enter',
    command: 'open',
    does: "Open the node's step in the step list (its actions), or a code node in the Code tab",
  },
  {
    keys: 'Space',
    command: 'select',
    does: 'Select an input field node as the input, or an output field node as the output',
  },
  { keys: 'M', command: 'map', does: 'Map the selected input field to the selected output field' },
  { keys: 'Delete or Backspace', command: 'remove', does: "Remove the node's step" },
  { keys: 'Alt+Up arrow', command: 'up', does: "Move the node's step up" },
  { keys: 'Alt+Down arrow', command: 'down', does: "Move the node's step down" },
  // WP-921 deliverable 4: the keyboard alternative to dragging a step.
  { keys: 'T', command: 'moveTo', does: 'Open the "Move to" menu of the node\'s step' },
  // WP-924b deliverable 3: the keyboard alternative to dragging a node (WCAG 2.5.7).
  { keys: 'Shift+arrow keys', command: 'nudge', does: 'Move the node one grid step on the canvas' },
  { keys: '?', command: 'help', does: 'Show these shortcuts' },
];

export interface KeyInput {
  key: string;
  /** Shift with an arrow key nudges the node (WP-924b); other keys ignore it. */
  shiftKey?: boolean;
  altKey: boolean;
  ctrlKey: boolean;
  metaKey: boolean;
}

/** The command a key press on the canvas stands for, or null to leave the key alone. */
export function commandFor(e: KeyInput): CanvasCommand | null {
  // Ctrl and Cmd combinations stay the browser's and the screen reader's.
  if (e.ctrlKey || e.metaKey) return null;
  if (e.altKey) return e.key === 'ArrowUp' ? 'up' : e.key === 'ArrowDown' ? 'down' : null;
  if (e.shiftKey && e.key.startsWith('Arrow')) return 'nudge';
  switch (e.key) {
    case 'ArrowDown':
    case 'ArrowRight':
      return 'next';
    case 'ArrowUp':
    case 'ArrowLeft':
      return 'previous';
    case 'Home':
      return 'first';
    case 'End':
      return 'last';
    case 'Enter':
      return 'open';
    case ' ':
      return 'select';
    case 'm':
    case 'M':
      return 'map';
    case 'Delete':
    case 'Backspace':
      return 'remove';
    case 't':
    case 'T':
      return 'moveTo';
    case '?':
      return 'help';
    default:
      return null;
  }
}

/** The node focus moves to for a moving command, from `current` (null: none has focus yet). */
export function moveFocus(
  order: readonly string[],
  current: string | null,
  command: 'next' | 'previous' | 'first' | 'last',
): string | undefined {
  if (order.length === 0) return undefined;
  const i = current === null ? -1 : order.indexOf(current);
  switch (command) {
    case 'first':
      return order[0];
    case 'last':
      return order.at(-1);
    case 'next':
      return order[Math.min(i + 1, order.length - 1)];
    case 'previous':
      return order[Math.max(i - 1, 0)];
  }
}
