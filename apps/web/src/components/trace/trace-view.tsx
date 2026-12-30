'use client';
import { TabsContent, TabsList, TabsRoot, TabsTrigger } from '@spur/ui';
import { useCallback, useMemo, useState } from 'react';
import {
  nodeTitle,
  rootPartners,
  supersededBranches,
  type TraceData,
  visibleLineage,
} from '../../lib/trace';
import { EventTimeline } from './event-timeline';
import { LineageGraph } from './lineage-graph';
import { LineageList } from './lineage-list';
import { NodeDetails } from './node-details';

export interface TraceViewProps {
  tenant: string;
  /** The artifact from the URL; highlighted in the graph and list. */
  artifactId: string;
  trace: TraceData;
}

/** The Trace screen: lineage graph or list, details of the selected node, event timeline. */
export function TraceView({ tenant, artifactId, trace }: TraceViewProps) {
  const [selectedId, setSelectedId] = useState<string | null>(artifactId);
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set());
  const branches = useMemo(() => supersededBranches(trace), [trace]);
  const visible = useMemo(() => visibleLineage(trace, collapsed), [trace, collapsed]);
  const root = useMemo(() => ({ id: trace.root.id, partners: rootPartners(trace) }), [trace]);
  const toggleBranch = useCallback((headId: string) => {
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (!next.delete(headId)) next.add(headId);
      return next;
    });
  }, []);
  const current = trace.nodes.find((n) => n.id === artifactId);
  const selected = visible.nodes.find((n) => n.id === selectedId);
  const shared = {
    tenant,
    currentId: artifactId,
    selectedId,
    visible,
    branches,
    onSelect: setSelectedId,
    onToggleBranch: toggleBranch,
    root,
  };
  return (
    <div className="flex flex-col gap-6">
      <header>
        <h1 className="text-2xl font-semibold">Trace</h1>
        <p className="text-fg-muted">
          {current ? nodeTitle(current) : artifactId} · {trace.nodes.length} artifacts,{' '}
          {trace.edges.length} links
        </p>
      </header>
      <div className="grid gap-4 xl:grid-cols-[1fr_24rem]">
        <section aria-labelledby="lineage-h" className="min-w-0">
          <h2 id="lineage-h" className="sr-only">
            Lineage
          </h2>
          <TabsRoot defaultValue="graph">
            <TabsList aria-label="Lineage view">
              <TabsTrigger value="graph">Graph</TabsTrigger>
              <TabsTrigger value="list">List</TabsTrigger>
            </TabsList>
            <TabsContent value="graph" className="pt-2">
              <LineageGraph {...shared} />
            </TabsContent>
            <TabsContent value="list" className="pt-2">
              <LineageList {...shared} />
            </TabsContent>
          </TabsRoot>
        </section>
        <aside aria-label="Node details">
          {selected ? (
            <NodeDetails
              node={selected}
              currentId={artifactId}
              rootPartners={selected.id === root.id ? root.partners : undefined}
            />
          ) : (
            <p className="text-sm text-fg-muted">Select a node to see its details.</p>
          )}
        </aside>
      </div>
      <EventTimeline nodes={trace.nodes} />
    </div>
  );
}
