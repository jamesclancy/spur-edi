// Node positions in the script (WP-924, REQ-WEB-025, Q-1170). The visual canvas's positions live
// in one structured comment at the end of the mapping script, after the default export:
//
//   /* spur-layout v1 {"nodes":{"<key>":[x,y],…},"sum":"<checksum>"} */
//
// so they are shared, versioned and published with the script, which stays the only stored form
// (REQ-WEB-015). The compiler drops comments, so the runtime never sees the block. Keys are hashes
// of a node's identity and positions are integers, so the block holds no script text, path or
// value and never contains `*/`; `sum` is a checksum of the `nodes` text, so a hand edit shows.
// A block that cannot be used is reported as `layoutWarning` and ignored, never an error.
// No I/O; loads without the TypeScript compiler (Q-970).
import { z } from 'zod';
import type { Expr, MappingGraph, Step } from './model.ts';

/**
 * The most bytes the block's comment may take (deliverable 5). A parsed block over it is ignored
 * with a warning; a rewrite over it drops the positions of the nodes furthest down the step order.
 * It keeps any script far below the 1 MiB source limit (REQ-SEC-007).
 */
export const LAYOUT_BLOCK_MAX_BYTES = 64 * 1024;

/** A node's position on the canvas. */
export interface Point {
  x: number;
  y: number;
}

/** Positions by node key (`nodeKey`). */
export type Positions = Readonly<Record<string, Point>>;

/** What a position change sets: a point, or null to drop the node's position. */
export type PositionChanges = Readonly<Record<string, Point | null>>;

/**
 * The largest coordinate the block holds, far beyond any canvas, so a position always prints as
 * a short integer.
 */
const MAX_COORDINATE = 1_000_000;
const KEY = /^[0-9a-f]{16}$/;
const MARKER = /^\/\*\s*spur-layout\b/;
const FORMAT = /^\/\*\s*spur-layout\s+v(\d+)\s+([\s\S]*?)\s*\*\/$/;
const VERSION = 1;

const coordinate = z.number().int().min(-MAX_COORDINATE).max(MAX_COORDINATE);

/** The block's JSON payload (deliverable 1). */
export const layoutBlockSchema = z
  .object({
    nodes: z.record(z.string().regex(KEY), z.tuple([coordinate, coordinate])),
    sum: z.string().regex(/^[0-9a-f]{8}$/),
  })
  .strict();

/** FNV-1a over the UTF-16 code units of a text, from a seed. */
function fnv(text: string, seed: number): number {
  let hash = seed;
  for (let i = 0; i < text.length; i++) {
    hash = Math.imul(hash ^ text.charCodeAt(i), 0x01000193) >>> 0;
  }
  return hash;
}

const hex = (n: number): string => n.toString(16).padStart(8, '0');

/** The checksum of the block's `nodes` text (`JSON.stringify` of the nodes). */
export const layoutChecksum = (nodes: string): string => hex(fnv(nodes, 0x811c9dc5));

/** Whether a comment's text is marked as a layout block. */
export const isLayoutMarker = (comment: string): boolean => MARKER.test(comment);

const isCoordinate = (n: unknown): n is number =>
  Number.isInteger(n) && Math.abs(n as number) <= MAX_COORDINATE;

/** Whether a key is a node key (16 lower-case hex digits), as the schema reads it. */
export const isNodeKey = (key: string): boolean => KEY.test(key);

/**
 * The positions the block may hold: hash keys and integer coordinates, as `layoutBlockSchema`
 * reads them. Anything else is never printed (review of #55): a key could close the comment.
 */
function usable(positions: Positions): Array<[string, Point]> {
  return Object.entries(positions).filter(
    ([k, p]) => isNodeKey(k) && isCoordinate(p?.x) && isCoordinate(p?.y),
  );
}

const hasUsable = (positions: Positions | undefined): positions is Positions =>
  positions !== undefined && usable(positions).length > 0;

/** The block's `nodes` text: usable positions in the order of `keys`, then any others. */
function nodesText(positions: Positions, keys: readonly string[] = []): string {
  const entries = new Map(usable(positions));
  const order = [...new Set([...keys.filter((k) => entries.has(k)), ...entries.keys()])];
  const nodes: Record<string, [number, number]> = {};
  for (const k of order) {
    const p = entries.get(k) as Point;
    nodes[k] = [p.x, p.y];
  }
  return JSON.stringify(nodes);
}

/** The text of `positions` as the block holds it, to tell whether positions changed. */
export const positionsText = (positions: Positions): string => nodesText(positions);

/** The block's comment for `positions`, nodes in the order of `keys` (step order). */
export function printLayoutBlock(positions: Positions, keys: readonly string[] = []): string {
  const nodes = nodesText(positions, keys);
  const body = ` spur-layout v${VERSION} {"nodes":${nodes},"sum":"${layoutChecksum(nodes)}"} `;
  // A last guard: the block never closes its own comment early.
  if (body.includes('*/')) throw new Error('a layout block may not contain the end of a comment');
  return `/*${body}*/`;
}

/** The positions a block comment holds, or why it cannot be used. */
export function readLayoutBlock(comment: string): { positions: Positions } | { warning: string } {
  if (comment.length > LAYOUT_BLOCK_MAX_BYTES) {
    return { warning: 'the saved layout is over 64 KiB, so it is ignored' };
  }
  const format = FORMAT.exec(comment);
  if (!format) return { warning: 'the saved layout comment is not valid' };
  if (Number(format[1]) !== VERSION) {
    return {
      warning: `the saved layout has version v${format[1]}, which this version does not read`,
    };
  }
  let json: unknown;
  try {
    json = JSON.parse(format[2] as string);
  } catch {
    return { warning: 'the saved layout comment is not valid JSON' };
  }
  const parsed = layoutBlockSchema.safeParse(json);
  if (!parsed.success) return { warning: 'the saved layout comment is not valid for its format' };
  const nodes = JSON.stringify(parsed.data.nodes);
  if (layoutChecksum(nodes) !== parsed.data.sum) {
    return { warning: 'the saved layout was changed by hand (its checksum does not match)' };
  }
  const positions: Record<string, Point> = {};
  for (const [k, [x, y]] of Object.entries(parsed.data.nodes)) positions[k] = { x, y };
  return { positions };
}

/** What the parser finds: the usable positions and the block's place, or a warning. */
export interface FoundBlock {
  positions?: Positions;
  warning?: string;
  /** The block at the fixed place: its line break (`lead`) and its comment (`start` to `end`). */
  block?: { lead: number; start: number; end: number };
}

/**
 * Finds the block in a parsed source: `exportEnd` is where the default export ends and `markers`
 * every comment marked as a block, in order. The fixed place is the last comment of the file, on
 * a line of its own after the export, with only white space after it. A marked comment anywhere
 * else is left as ordinary comment text and reported; a rewrite never removes it (Q-1212, decided 2027-01-01).
 */
export function findLayoutBlock(
  source: string,
  exportEnd: number,
  markers: ReadonlyArray<{ start: number; end: number }>,
): FoundBlock {
  const last = markers.at(-1);
  if (!last) return {};
  const before = source.slice(exportEnd, last.start);
  const fixed = /\n[ \t]*$/.test(before) && /^\s*$/.test(source.slice(last.end));
  let block: FoundBlock['block'];
  if (fixed) {
    const nl = source.lastIndexOf('\n', last.start);
    block = { lead: source[nl - 1] === '\r' ? nl - 1 : nl, start: last.start, end: last.end };
  }
  const where = block ? { block } : {};
  if (markers.length > 1) {
    return {
      ...where,
      warning: 'the script has more than one spur-layout comment, so the layout is ignored',
    };
  }
  if (!block) {
    return {
      warning:
        'the spur-layout comment must be at the end of the script, on its own line after the default export, so it is ignored',
    };
  }
  const read = readLayoutBlock(source.slice(last.start, last.end));
  return 'warning' in read
    ? { block, warning: read.warning }
    : { block, positions: read.positions };
}

/**
 * The text after the parsed module's body with the block as `graph` has it now (the printer's
 * `original` path). `tail` starts at offset `from` of the source. Unchanged positions copy the
 * text byte for byte; changed ones rewrite only the block, add it at the end or remove it.
 */
export function layoutTail(graph: MappingGraph, tail: string, from: number): string {
  const layout = graph.layout;
  const parsed = layout?.positions;
  const positions = graph.positions;
  if (positions === undefined ? parsed === undefined : positionsText(positions) === parsed) {
    return tail;
  }
  const empty = !hasUsable(positions);
  const text = hasUsable(positions) ? printLayoutBlock(positions) : '';
  const block = layout?.block;
  if (block) {
    return empty
      ? tail.slice(0, block.lead - from) + tail.slice(block.end - from)
      : tail.slice(0, block.start - from) + text + tail.slice(block.end - from);
  }
  if (empty) return tail;
  const nl = /\r?\n/.exec(tail)?.[0] ?? '\n';
  return tail.endsWith('\n') ? `${tail}${text}${nl}` : `${tail}${nl}${text}`;
}

/** The block as the library style prints it after the module, with its line break, or ''. */
export const layoutLines = (graph: MappingGraph): string =>
  hasUsable(graph.positions) ? `${printLayoutBlock(graph.positions)}\n` : '';

// ---- node keys ----

/**
 * What a canvas node stands for (deliverable 2): a read's or a target's address, a variable's or
 * a loop item's name, a function's or an action's call (its kind and settings), or a statement
 * (a code, guard or return node). Never a step index or a source offset.
 */
export type NodeIdentity =
  | { address: { path: string; field?: string } }
  | { name: string }
  | { expr: Expr }
  | { step: Step };

/**
 * A canvas node as a key sees it: its kind (`read`, `target`, …), its identity and, for a node of
 * a value (a read, a function, a context value), the identity of the variable, target or action
 * it feeds, so that the same read in two steps gets two keys that a step move never swaps.
 */
export interface KeyedNode {
  kind: string;
  identity: NodeIdentity;
  within?: NodeIdentity;
}

/** Fields that place a value in the source or spell it, which a key ignores. */
const PLACE = new Set(['span', 'layout', 'note', 'raw']);

/** A value as JSON with sorted keys and without its source places. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([k, v]) => !PLACE.has(k) && v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

const identityText = (identity: NodeIdentity): string => {
  if ('address' in identity)
    return `a${canonical([identity.address.path, identity.address.field ?? null])}`;
  if ('name' in identity) return `n${canonical(identity.name)}`;
  if ('expr' in identity) return `e${canonical(identity.expr)}`;
  return `s${canonical(identity.step)}`;
};

/**
 * A node's key: a hash of its kind, its identity and its occurrence among the nodes with the same
 * kind and identity (0 for the first), as 16 hex digits. It survives edits elsewhere and step moves.
 */
export function nodeKey(node: KeyedNode, occurrence = 0): string {
  const text = `${nodeText(node)}\u0000${occurrence}`;
  return hex(fnv(text, 0x811c9dc5)) + hex(fnv(text, 0x050c5d1f));
}

const nodeText = (node: KeyedNode): string =>
  [
    canonical(node.kind),
    identityText(node.identity),
    node.within === undefined ? '' : identityText(node.within),
  ].join('\u0000');

/** The keys of a canvas's nodes in order, counting each identity's occurrences. */
export function nodeKeys(nodes: readonly KeyedNode[]): string[] {
  const seen = new Map<string, number>();
  return nodes.map((node) => {
    const id = nodeText(node);
    const n = seen.get(id) ?? 0;
    seen.set(id, n + 1);
    return nodeKey(node, n);
  });
}

// ---- operations ----

/** Why a position change was refused (the shape of the other edits' `EditFailure`). */
interface PositionFailure {
  kind: 'failure';
  reason: string;
}

/**
 * The graph with positions changed (deliverable 6): `changes` sets or drops positions by key, and
 * `keys` lists every node key of the canvas in step order. Positions whose key is not in `keys`
 * are dropped, and positions are rounded to integers. When the block would exceed
 * `LAYOUT_BLOCK_MAX_BYTES`, the positions of the last nodes in step order are dropped and
 * `positionsDropped` says how many. A key that is not a `nodeKey` hash is refused (review of
 * #55). Q-1211 (decided 2027-01-01): the library cannot list the canvas's nodes (they are made in
 * apps/web), so the caller passes their keys.
 */
export function setPositions(
  graph: MappingGraph,
  changes: PositionChanges,
  keys: readonly string[],
): MappingGraph | PositionFailure {
  const bad = [...keys, ...Object.keys(changes)].find((k) => !isNodeKey(k));
  if (bad !== undefined) {
    return { kind: 'failure', reason: 'a node key must be 16 lower-case hex digits (nodeKey)' };
  }
  const current = graph.positions ?? {};
  const next: Record<string, Point> = {};
  for (const k of new Set(keys)) {
    const change = Object.hasOwn(changes, k) ? changes[k] : undefined;
    const p = change === undefined ? current[k] : change;
    if (!p) continue;
    // `+ 0` turns -0 into 0, which the block prints as 0 anyway.
    const x = Math.round(p.x) + 0;
    const y = Math.round(p.y) + 0;
    if (
      !Number.isFinite(x) ||
      !Number.isFinite(y) ||
      Math.max(Math.abs(x), Math.abs(y)) > MAX_COORDINATE
    ) {
      return {
        kind: 'failure',
        reason: `a node position must be a number within ±${MAX_COORDINATE}`,
      };
    }
    next[k] = { x, y };
  }
  const order = Object.keys(next);
  let dropped = 0;
  while (printLayoutBlock(next).length > LAYOUT_BLOCK_MAX_BYTES) {
    // Each entry takes at least 24 bytes, so drop a batch at a time when far over.
    const over = printLayoutBlock(next).length - LAYOUT_BLOCK_MAX_BYTES;
    const n = Math.max(1, Math.floor(over / 64));
    for (const k of order.splice(order.length - n, n)) delete next[k];
    dropped += n;
  }
  const { positionsDropped: _was, ...rest } = graph;
  return { ...rest, positions: next, ...(dropped > 0 ? { positionsDropped: dropped } : {}) };
}

/** The graph with no positions (deliverable 6): printing it removes the block, also a broken one. */
export function resetPositions(graph: MappingGraph): MappingGraph {
  const { positionsDropped: _was, layout, ...rest } = graph;
  if (!layout) return { ...rest, positions: {} };
  const { positions: _parsed, ...kept } = layout;
  return { ...rest, positions: {}, layout: kept };
}
