'use client';
import { cn, focusRing, StatusBadge } from '@spur/ui';
import Link from 'next/link';
import {
  type CollapsedBranch,
  layoutLineage,
  nodeTitle,
  STAGE_LABEL,
  STAGES,
  STATUS_LABEL,
  type SupersededBranch,
  statusTone,
  type TraceNode,
  traceHref,
  type VisibleLineage,
} from '../../lib/trace';

export interface LineageListProps {
  tenant: string;
  currentId: string;
  selectedId: string | null;
  visible: VisibleLineage;
  branches: SupersededBranch[];
  onSelect: (id: string) => void;
  onToggleBranch: (headId: string) => void;
}

const control = cn('rounded px-2 py-1 text-sm underline', focusRing);

/**
 * The lineage as a keyboard and screen-reader friendly list, equivalent to the graph: one section
 * per stage, every node a focusable control, edges as "from" text (REQ-WEB-007, WP-508 AC6).
 */
export function LineageList({
  tenant,
  currentId,
  selectedId,
  visible,
  branches,
  onSelect,
  onToggleBranch,
}: LineageListProps) {
  const layout = layoutLineage(visible);
  const byId = new Map(visible.nodes.map((n) => [n.id, n]));
  const heads = new Set(branches.map((b) => b.headId));
  const parents = new Map<string, string[]>();
  for (const e of visible.edges)
    parents.set(e.childId, [...(parents.get(e.childId) ?? []), e.parentId]);
  type Item = { kind: 'node'; node: TraceNode } | { kind: 'collapsed'; collapsed: CollapsedBranch };
  const items: Item[] = [
    ...visible.nodes.map((node) => ({ kind: 'node' as const, node })),
    ...visible.collapsed.map((collapsed) => ({ kind: 'collapsed' as const, collapsed })),
  ];
  const idOf = (i: Item) => (i.kind === 'node' ? i.node.id : i.collapsed.id);
  const rowOf = (i: Item) => layout.get(idOf(i))?.row ?? 0;

  return (
    <div data-testid="lineage-list" className="flex flex-col gap-4">
      {STAGES.map((stage) => {
        const inStage = items
          .filter((i) => (i.kind === 'node' ? i.node.stage : i.collapsed.stage) === stage)
          .sort((a, b) => rowOf(a) - rowOf(b));
        if (inStage.length === 0) return null;
        return (
          <section key={stage} aria-labelledby={`stage-${stage}`}>
            <h3 id={`stage-${stage}`} className="mb-1 text-sm font-semibold">
              {STAGE_LABEL[stage]}
            </h3>
            <ul className="flex flex-col gap-1">
              {inStage.map((item) => {
                if (item.kind === 'collapsed') {
                  const n = item.collapsed.branch.memberIds.length;
                  return (
                    <li
                      key={item.collapsed.id}
                      className="flex items-center gap-2 rounded border border-dashed border-border p-2 text-sm"
                    >
                      Superseded branch: {n} {n === 1 ? 'artifact' : 'artifacts'} hidden
                      <button
                        type="button"
                        className={control}
                        onClick={() => onToggleBranch(item.collapsed.branch.headId)}
                      >
                        Expand branch
                      </button>
                    </li>
                  );
                }
                const { node } = item;
                const title = nodeTitle(node);
                const from = (parents.get(node.id) ?? [])
                  .map((p) => byId.get(p))
                  .filter((p) => p !== undefined)
                  .map(nodeTitle);
                const superseded = node.status === 'SUPERSEDED';
                return (
                  <li
                    key={node.id}
                    data-node-id={node.id}
                    className={cn(
                      'flex flex-wrap items-center gap-2 rounded border p-2 text-sm',
                      superseded ? 'border-dashed border-border' : 'border-border',
                      node.id === currentId && 'ring-2 ring-accent',
                    )}
                  >
                    <button
                      type="button"
                      aria-pressed={selectedId === node.id}
                      aria-current={node.id === currentId ? 'true' : undefined}
                      className={cn('rounded px-1 text-left font-medium', focusRing)}
                      onClick={() => onSelect(node.id)}
                    >
                      {title}
                    </button>
                    <StatusBadge tone={statusTone(node.status)}>
                      {STATUS_LABEL[node.status]}
                    </StatusBadge>
                    {node.id === currentId && (
                      <span className="text-xs font-medium text-accent">This artifact</span>
                    )}
                    <span className="text-xs text-fg-muted">
                      {from.length ? `from ${from.join(', ')}` : 'start of lineage'}
                    </span>
                    {node.id !== currentId && (
                      <Link
                        className={control}
                        href={traceHref(tenant, node.id)}
                        aria-label={`Open trace of ${title}`}
                      >
                        Open
                      </Link>
                    )}
                    {heads.has(node.id) && (
                      <button
                        type="button"
                        className={control}
                        onClick={() => onToggleBranch(node.id)}
                      >
                        Collapse branch
                      </button>
                    )}
                  </li>
                );
              })}
            </ul>
          </section>
        );
      })}
    </div>
  );
}
