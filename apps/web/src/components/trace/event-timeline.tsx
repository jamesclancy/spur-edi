'use client';
import { cn, focusRing, StatusBadge, Time } from '@spur/ui';
import { useId, useMemo, useState } from 'react';
import type { EventLevel } from '../../gql/graphql';
import {
  filterTimeline,
  LEVEL_TONE,
  LEVELS,
  mergeTimeline,
  nodeTitle,
  type TraceNode,
} from '../../lib/trace';

const select = cn(
  'rounded-md border border-border bg-surface px-2 py-1 text-sm text-fg',
  focusRing,
);
const levelLabel = (l: EventLevel) => l.charAt(0) + l.slice(1).toLowerCase();

/** Every event of every node in time order, filterable by node and level (WP-508 AC3). */
export function EventTimeline({ nodes }: { nodes: readonly TraceNode[] }) {
  const [nodeId, setNodeId] = useState('');
  const [level, setLevel] = useState('');
  const ids = useId();
  const all = useMemo(() => mergeTimeline(nodes), [nodes]);
  const titles = useMemo(() => new Map(nodes.map((n) => [n.id, nodeTitle(n)])), [nodes]);
  const shown = filterTimeline(all, {
    nodeId: nodeId || null,
    level: (level || null) as EventLevel | null,
  });
  return (
    <section aria-labelledby={`${ids}-h`} className="flex flex-col gap-2">
      <h2 id={`${ids}-h`} className="text-lg font-semibold">
        Timeline
      </h2>
      <div className="flex flex-wrap gap-4">
        <label className="flex items-center gap-2 text-sm">
          Node
          <select className={select} value={nodeId} onChange={(e) => setNodeId(e.target.value)}>
            <option value="">All nodes</option>
            {nodes.map((n) => (
              <option key={n.id} value={n.id}>
                {titles.get(n.id)}
              </option>
            ))}
          </select>
        </label>
        <label className="flex items-center gap-2 text-sm">
          Level
          <select className={select} value={level} onChange={(e) => setLevel(e.target.value)}>
            <option value="">All levels</option>
            {LEVELS.map((l) => (
              <option key={l} value={l}>
                {levelLabel(l)}
              </option>
            ))}
          </select>
        </label>
      </div>
      <p className="text-sm text-fg-muted" aria-live="polite">
        {shown.length} of {all.length} events
      </p>
      <ol data-testid="timeline" className="flex flex-col divide-y divide-muted">
        {shown.map((e) => (
          <li
            key={e.key}
            data-testid="timeline-entry"
            data-node-id={e.nodeId}
            data-level={e.level}
            className="flex flex-wrap items-center gap-2 py-1 text-sm"
          >
            <Time value={e.at} className="tabular-nums" />
            <StatusBadge tone={LEVEL_TONE[e.level]}>{levelLabel(e.level)}</StatusBadge>
            {e.code && <code className="text-xs">{e.code}</code>}
            <span>{e.message}</span>
            <span className="text-xs text-fg-muted">{titles.get(e.nodeId)}</span>
          </li>
        ))}
      </ol>
    </section>
  );
}
