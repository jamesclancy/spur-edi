import type { StatusTone } from '@spur/ui';
import type { ArtifactStage, ArtifactStatus, EventLevel, TraceQuery } from '../gql/graphql';

// Pure lineage logic for the Trace screen (WP-508): stage layout, superseded branches and the
// merged event timeline. The React components only render what these functions return.

export type TraceData = TraceQuery['trace'];
export type TraceNode = TraceData['nodes'][number];
export type TraceEdge = TraceData['edges'][number];

/** Section 3 stages in pipeline order; the graph lays them out left to right. */
export const STAGES = [
  'RECEIVED',
  'PARSED',
  'TRANSLATED',
  'ENVELOPED',
  'SENT',
] as const satisfies readonly ArtifactStage[];

export const STAGE_LABEL: Record<ArtifactStage, string> = {
  RECEIVED: 'Received',
  PARSED: 'Parsed',
  TRANSLATED: 'Translated',
  ENVELOPED: 'Enveloped',
  SENT: 'Sent',
};

export const STATUS_LABEL: Record<ArtifactStatus, string> = {
  QUEUED: 'Queued',
  PROCESSING: 'Processing',
  OK: 'OK',
  ERROR: 'Error',
  DISCARDED: 'Discarded',
  SUPERSEDED: 'Superseded',
};

const STATUS_TONE: Record<ArtifactStatus, StatusTone> = {
  QUEUED: 'info',
  PROCESSING: 'info',
  OK: 'success',
  ERROR: 'danger',
  DISCARDED: 'neutral',
  SUPERSEDED: 'neutral',
};

export const LEVELS = ['INFO', 'WARN', 'ERROR'] as const satisfies readonly EventLevel[];

export const LEVEL_TONE: Record<EventLevel, StatusTone> = {
  INFO: 'info',
  WARN: 'warning',
  ERROR: 'danger',
};

/** Status colour; every badge shows the status text too, so colour is never the only cue. */
export function statusTone(status: ArtifactStatus): StatusTone {
  return STATUS_TONE[status];
}

const sentence = (value: string) => value.charAt(0) + value.slice(1).toLowerCase();

/** "Inbound file", "Outbound document" and so on. */
export function kindLabel(node: Pick<TraceNode, 'kind' | 'direction'>): string {
  return `${node.direction === 'IN' ? 'Inbound' : 'Outbound'} ${node.kind.toLowerCase()}`;
}

/** A short human name for a node: its filename, or its message type and business reference. */
export function nodeTitle(node: TraceNode): string {
  const detail =
    node.filename ?? ([node.messageType, node.businessRef].filter(Boolean).join(' ') || node.id);
  return `${kindLabel(node)} ${detail}`;
}

/** Acknowledgement state for outbound files; null where it does not apply. */
export function ackLabel(node: TraceNode): string | null {
  if (node.kind !== 'FILE' || node.direction !== 'OUT') return null;
  return sentence(node.ackState);
}

export const asIso = (value: unknown): string => String(value);

// ----- superseded branches -----

export interface SupersededBranch {
  /** The superseded node whose parents are all live; the branch hangs from here. */
  headId: string;
  /** The head and every superseded node below it, head first. */
  memberIds: string[];
}

function childrenIndex(edges: readonly TraceEdge[]): Map<string, string[]> {
  const index = new Map<string, string[]>();
  for (const e of edges) index.set(e.parentId, [...(index.get(e.parentId) ?? []), e.childId]);
  return index;
}

function parentsIndex(edges: readonly TraceEdge[]): Map<string, string[]> {
  const index = new Map<string, string[]>();
  for (const e of edges) index.set(e.childId, [...(index.get(e.childId) ?? []), e.parentId]);
  return index;
}

/**
 * Branches of superseded artifacts (section 8: reprocess supersedes the old descendants). Each
 * branch starts at a superseded node with no superseded parent and holds the superseded nodes
 * reachable below it.
 */
export function supersededBranches(trace: Pick<TraceData, 'nodes' | 'edges'>): SupersededBranch[] {
  const byId = new Map(trace.nodes.map((n) => [n.id, n]));
  const isSuperseded = (id: string) => byId.get(id)?.status === 'SUPERSEDED';
  const children = childrenIndex(trace.edges);
  const parents = parentsIndex(trace.edges);
  const branches: SupersededBranch[] = [];
  for (const node of orderNodes(trace.nodes, trace.edges)) {
    if (!isSuperseded(node.id)) continue;
    if ((parents.get(node.id) ?? []).some(isSuperseded)) continue;
    const members = [node.id];
    const seen = new Set(members);
    for (let i = 0; i < members.length; i++) {
      for (const child of children.get(members[i] ?? '') ?? []) {
        if (isSuperseded(child) && !seen.has(child)) {
          seen.add(child);
          members.push(child);
        }
      }
    }
    branches.push({ headId: node.id, memberIds: members });
  }
  return branches;
}

// ----- visible lineage and layout -----

/** A collapsed superseded branch, drawn as one placeholder in place of its head. */
export interface CollapsedBranch {
  id: string;
  branch: SupersededBranch;
  stage: ArtifactStage;
  createdAt: string;
  /** Visible parents of the head, so the placeholder stays attached to the lineage. */
  parentIds: string[];
}

export interface VisibleLineage {
  nodes: TraceNode[];
  edges: TraceEdge[];
  collapsed: CollapsedBranch[];
}

export const collapsedId = (headId: string) => `collapsed:${headId}`;

/** The nodes and edges left once the branches whose heads are in `collapsedHeads` fold away. */
export function visibleLineage(
  trace: Pick<TraceData, 'nodes' | 'edges'>,
  collapsedHeads: ReadonlySet<string>,
): VisibleLineage {
  const byId = new Map(trace.nodes.map((n) => [n.id, n]));
  const hidden = new Set<string>();
  const folded: SupersededBranch[] = [];
  for (const b of supersededBranches(trace)) {
    if (!collapsedHeads.has(b.headId)) continue;
    folded.push(b);
    for (const id of b.memberIds) hidden.add(id);
  }
  const parents = parentsIndex(trace.edges);
  return {
    nodes: trace.nodes.filter((n) => !hidden.has(n.id)),
    edges: trace.edges.filter((e) => !hidden.has(e.parentId) && !hidden.has(e.childId)),
    collapsed: folded.map((branch) => {
      const head = byId.get(branch.headId) as TraceNode;
      return {
        id: collapsedId(branch.headId),
        branch,
        stage: head.stage,
        createdAt: asIso(head.createdAt),
        parentIds: (parents.get(branch.headId) ?? []).filter((p) => !hidden.has(p)),
      };
    }),
  };
}

interface Orderable {
  id: string;
  createdAt: unknown;
}

const byCreated = (a: Orderable, b: Orderable) =>
  asIso(a.createdAt).localeCompare(asIso(b.createdAt)) || a.id.localeCompare(b.id);

/**
 * Nodes in depth-first order from the roots, oldest first at every level, so children sit near
 * their parents. Nodes unreachable from a root (a cycle, which lineage should never have) follow.
 */
export function orderNodes<T extends Orderable>(
  nodes: readonly T[],
  edges: readonly { parentId: string; childId: string }[],
): T[] {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const children = new Map<string, T[]>();
  const hasParent = new Set<string>();
  for (const e of edges) {
    const child = byId.get(e.childId);
    if (!child || !byId.has(e.parentId)) continue;
    hasParent.add(e.childId);
    children.set(e.parentId, [...(children.get(e.parentId) ?? []), child]);
  }
  const out: T[] = [];
  const seen = new Set<string>();
  const visit = (n: T) => {
    if (seen.has(n.id)) return;
    seen.add(n.id);
    out.push(n);
    for (const c of [...(children.get(n.id) ?? [])].sort(byCreated)) visit(c);
  };
  for (const root of nodes.filter((n) => !hasParent.has(n.id)).sort(byCreated)) visit(root);
  for (const n of [...nodes].sort(byCreated)) visit(n);
  return out;
}

export const COLUMN_WIDTH = 300;
export const ROW_HEIGHT = 230;

export interface Placement {
  column: number;
  row: number;
  x: number;
  y: number;
}

/**
 * Left-to-right layout by stage: one column per section 3 stage, rows in lineage order within a
 * column. Collapsed branches take their head's slot.
 */
export function layoutLineage(visible: VisibleLineage): Map<string, Placement> {
  const items: (Orderable & { stage: ArtifactStage })[] = [...visible.nodes, ...visible.collapsed];
  const edges = [
    ...visible.edges,
    ...visible.collapsed.flatMap((c) =>
      c.parentIds.map((parentId) => ({ parentId, childId: c.id })),
    ),
  ];
  const rows = new Map<ArtifactStage, number>();
  const placements = new Map<string, Placement>();
  for (const item of orderNodes(items, edges)) {
    const column = STAGES.indexOf(item.stage);
    const row = rows.get(item.stage) ?? 0;
    rows.set(item.stage, row + 1);
    placements.set(item.id, { column, row, x: column * COLUMN_WIDTH, y: row * ROW_HEIGHT });
  }
  return placements;
}

// ----- timeline -----

export interface TimelineEntry {
  key: string;
  nodeId: string;
  at: string;
  level: EventLevel;
  code: string | null;
  message: string;
}

/** Every event of every node, oldest first; ties keep node order and event order. */
export function mergeTimeline(nodes: readonly TraceNode[]): TimelineEntry[] {
  const entries = nodes.flatMap((n, nodeIndex) =>
    n.events.map((e, i) => ({
      entry: {
        key: `${n.id}:${i}`,
        nodeId: n.id,
        at: asIso(e.at),
        level: e.level,
        code: e.code ?? null,
        message: e.message,
      },
      nodeIndex,
      i,
    })),
  );
  entries.sort(
    (a, b) =>
      Date.parse(a.entry.at) - Date.parse(b.entry.at) || a.nodeIndex - b.nodeIndex || a.i - b.i,
  );
  return entries.map((e) => e.entry);
}

export interface TimelineFilter {
  nodeId?: string | null;
  level?: EventLevel | null;
}

export function filterTimeline(
  entries: readonly TimelineEntry[],
  filter: TimelineFilter,
): TimelineEntry[] {
  return entries.filter(
    (e) =>
      (filter.nodeId == null || e.nodeId === filter.nodeId) &&
      (filter.level == null || e.level === filter.level),
  );
}

// ----- links -----

export function traceHref(tenant: string, artifactId: string): string {
  return `/t/${encodeURIComponent(tenant)}/trace/${encodeURIComponent(artifactId)}`;
}

// ----- partners of the received file -----

type Partner = TraceNode['fromPartner'];

/**
 * The partners a node card and its details show. `stored` is the node's own; for the root,
 * `derived` is the pair its inbound documents agree on, `several` when they differ, `none` when no
 * document names a partner.
 */
export type NodePartners =
  | { kind: 'stored'; from: Partner; to: Partner }
  | { kind: 'derived'; from: Partner; to: Partner }
  | { kind: 'several' }
  | { kind: 'none' };

/**
 * SPEC-Q-1047: the received file's partners, derived from the inbound documents of the loaded
 * trace (partners come from the envelope at parse time, and one file can hold several
 * interchanges). Partners stored on the root win. A missing side counts as a value, so an unknown
 * sender on one document and a known one on another is a difference. The trace holds only nodes
 * the API returned to this member, so this cannot reveal an out-of-scope partner.
 */
export function rootPartners(trace: Pick<TraceData, 'root' | 'nodes'>): NodePartners {
  const root = trace.nodes.find((n) => n.id === trace.root.id);
  if (!root) return { kind: 'none' };
  if (root.fromPartner || root.toPartner) {
    return { kind: 'stored', from: root.fromPartner, to: root.toPartner };
  }
  const docs = trace.nodes.filter((n) => n.kind === 'DOCUMENT' && n.direction === 'IN');
  const known = docs.filter((d) => d.fromPartner || d.toPartner);
  const [first] = known;
  if (!first) return { kind: 'none' };
  const key = (d: TraceNode) => `${d.fromPartner?.id ?? ''}\u0000${d.toPartner?.id ?? ''}`;
  if (docs.some((d) => key(d) !== key(first))) return { kind: 'several' };
  return { kind: 'derived', from: first.fromPartner, to: first.toPartner };
}

/** The partners to show for a node: the root's derived ones for the root, else its own. */
export function partnersFor(
  node: TraceNode,
  root: { id: string; partners: NodePartners } | undefined,
): NodePartners {
  if (root && node.id === root.id) return root.partners;
  return { kind: 'stored', from: node.fromPartner, to: node.toPartner };
}
