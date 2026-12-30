'use client';
import '@xyflow/react/dist/style.css';
import { cn, focusRing } from '@spur/ui';
import {
  Background,
  Controls,
  type Edge,
  Handle,
  MarkerType,
  type Node,
  type NodeProps,
  Position,
  ReactFlow,
} from '@xyflow/react';
import Link from 'next/link';
import { useMemo } from 'react';
import {
  type CollapsedBranch,
  layoutLineage,
  type NodePartners,
  nodeTitle,
  partnersFor,
  STAGE_LABEL,
  STAGES,
  type SupersededBranch,
  type TraceNode,
  traceHref,
  type VisibleLineage,
} from '../../lib/trace';
import { NodeFacts } from './node-facts';

// Type aliases, not interfaces: React Flow node data must be assignable to Record<string, unknown>.
type Shared = {
  tenant: string;
  currentId: string;
  selectedId: string | null;
  onSelect: (id: string) => void;
  onToggleBranch: (headId: string) => void;
  /** The trace root and the partners its card shows (WP-843, Q-1047). */
  root?: { id: string; partners: NodePartners };
};

type ArtifactNodeData = Shared & { node: TraceNode; branchHead: boolean };
type CollapsedNodeData = Shared & { collapsed: CollapsedBranch };
type ArtifactFlowNode = Node<ArtifactNodeData, 'artifact'>;
type CollapsedFlowNode = Node<CollapsedNodeData, 'collapsed'>;

/**
 * Low enough that fit view shows a whole lineage on a laptop-width pane. Card targets may then be
 * under 24 px; WCAG 2.5.8 is met because the List tab offers every card action at full size.
 */
const MIN_ZOOM = 0.1;
/**
 * Card controls are out of the tab order: the canvas does not pan to follow focus, so focus could
 * land off-screen (WCAG 2.4.11, 2.4.3). Keyboard users use the List tab, which offers every action.
 */
const NOT_TABBABLE = -1;
const HINT_ID = 'lineage-graph-hint';
const small = cn(
  'inline-flex min-h-9 min-w-9 items-center rounded px-2 text-sm underline',
  focusRing,
);

function ArtifactCard({ data }: NodeProps<ArtifactFlowNode>) {
  const { node, tenant, currentId, selectedId, onSelect, onToggleBranch, branchHead, root } = data;
  const superseded = node.status === 'SUPERSEDED';
  const current = node.id === currentId;
  const title = nodeTitle(node);
  return (
    <article
      data-testid="trace-node"
      data-node-id={node.id}
      data-superseded={superseded || undefined}
      aria-current={current ? 'true' : undefined}
      className={cn(
        'w-64 rounded-md border bg-surface p-2 text-fg shadow-sm',
        superseded ? 'border-dashed border-border opacity-75' : 'border-border',
        current && 'ring-4 ring-accent',
        selectedId === node.id && 'outline-2 outline-offset-2 outline-focus',
      )}
    >
      <Handle type="target" position={Position.Left} isConnectable={false} />
      <header className="mb-1 flex items-start justify-between gap-1">
        <h3 className="text-sm font-semibold break-all">{title}</h3>
        {current && <span className="shrink-0 text-xs font-medium text-accent">This artifact</span>}
      </header>
      <NodeFacts node={node} partners={partnersFor(node, root)} />
      <div className="nodrag mt-1 flex flex-wrap gap-1">
        <button
          type="button"
          className={small}
          tabIndex={NOT_TABBABLE}
          aria-label={`Details of ${title}`}
          onClick={() => onSelect(node.id)}
        >
          Details
        </button>
        {!current && (
          <Link
            className={small}
            href={traceHref(tenant, node.id)}
            tabIndex={NOT_TABBABLE}
            aria-label={`Open trace of ${title}`}
          >
            Open
          </Link>
        )}
        {branchHead && (
          <button
            type="button"
            className={small}
            tabIndex={NOT_TABBABLE}
            aria-label={`Collapse branch of ${title}`}
            onClick={() => onToggleBranch(node.id)}
          >
            Collapse branch
          </button>
        )}
      </div>
      <Handle type="source" position={Position.Right} isConnectable={false} />
    </article>
  );
}

function CollapsedCard({ data }: NodeProps<CollapsedFlowNode>) {
  const { collapsed, onToggleBranch } = data;
  const count = collapsed.branch.memberIds.length;
  return (
    <article
      data-testid="trace-collapsed"
      className="w-64 rounded-md border border-dashed border-border bg-muted p-2 text-fg"
    >
      <Handle type="target" position={Position.Left} isConnectable={false} />
      <p className="text-sm">
        Superseded branch: {count} {count === 1 ? 'artifact' : 'artifacts'} hidden
      </p>
      <button
        type="button"
        className={cn('nodrag', small)}
        tabIndex={NOT_TABBABLE}
        onClick={() => onToggleBranch(collapsed.branch.headId)}
      >
        Expand branch
      </button>
    </article>
  );
}

const nodeTypes = { artifact: ArtifactCard, collapsed: CollapsedCard };

export type LineageGraphProps = Shared & {
  visible: VisibleLineage;
  branches: SupersededBranch[];
};

/** The lineage as a React Flow canvas, one column per stage (WP-508 AC1). */
export function LineageGraph({ visible, branches, ...shared }: LineageGraphProps) {
  const { nodes, edges } = useMemo(() => {
    const layout = layoutLineage(visible);
    const heads = new Set(branches.map((b) => b.headId));
    const superseded = new Set(
      visible.nodes.filter((n) => n.status === 'SUPERSEDED').map((n) => n.id),
    );
    const flowNodes: (ArtifactFlowNode | CollapsedFlowNode)[] = [
      ...visible.nodes.map(
        (node): ArtifactFlowNode => ({
          id: node.id,
          type: 'artifact',
          position: layout.get(node.id) ?? { x: 0, y: 0 },
          data: { ...shared, node, branchHead: heads.has(node.id) },
        }),
      ),
      ...visible.collapsed.map(
        (collapsed): CollapsedFlowNode => ({
          id: collapsed.id,
          type: 'collapsed',
          position: layout.get(collapsed.id) ?? { x: 0, y: 0 },
          data: { ...shared, collapsed },
        }),
      ),
    ];
    const edge = (parentId: string, childId: string, dashed: boolean): Edge => ({
      id: `${parentId}->${childId}`,
      source: parentId,
      target: childId,
      markerEnd: { type: MarkerType.ArrowClosed },
      style: dashed ? { strokeDasharray: '6 4' } : undefined,
    });
    const flowEdges = [
      ...visible.edges.map((e) => edge(e.parentId, e.childId, superseded.has(e.childId))),
      ...visible.collapsed.flatMap((c) => c.parentIds.map((p) => edge(p, c.id, true))),
    ];
    return { nodes: flowNodes, edges: flowEdges };
  }, [visible, branches, shared]);

  return (
    <div className="flex flex-col gap-1">
      <p className="text-xs text-fg-muted">
        Stages left to right: {STAGES.map((s) => STAGE_LABEL[s]).join(', ')}
      </p>
      <p id={HINT_ID} className="text-xs text-fg-muted">
        For keyboard or screen reader use, open the List tab: it has every node and action. The
        graph's node controls are mouse only.
      </p>
      <section
        data-testid="lineage-graph"
        className="h-[560px] rounded-md border border-border bg-bg"
        aria-label="Lineage graph"
        aria-describedby={HINT_ID}
      >
        <ReactFlow
          nodes={nodes}
          edges={edges}
          nodeTypes={nodeTypes}
          nodesDraggable={false}
          nodesConnectable={false}
          nodesFocusable={false}
          edgesFocusable={false}
          elementsSelectable={false}
          onNodeClick={(_, n) => {
            if (n.type === 'artifact') shared.onSelect(n.id);
          }}
          fitView
          fitViewOptions={{ minZoom: MIN_ZOOM, padding: 0.05 }}
          minZoom={MIN_ZOOM}
        >
          <Background />
          <Controls showInteractive={false} />
        </ReactFlow>
      </section>
    </div>
  );
}
