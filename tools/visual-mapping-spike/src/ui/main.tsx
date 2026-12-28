// The dev-only page of the spike (WP-710 deliverable 2): pick a sample mapping, see its graph in
// React Flow, and the TypeScript printed back from that graph. Throwaway; not part of apps/web.
import { Background, Controls, type Edge, type Node, Position, ReactFlow } from '@xyflow/react';
import '@xyflow/react/dist/style.css';
import { StrictMode, useMemo, useState } from 'react';
import { createRoot } from 'react-dom/client';
import csv from '../../../../packages/test-fixtures/mappings/samples/csv-orders-to-edifact/mapping.ts?raw';
import section10 from '../../../../packages/test-fixtures/mappings/samples/edifact-orders-to-json/mapping.ts?raw';
import skipFail from '../../../../packages/test-fixtures/mappings/samples/orders-skip-and-fail/mapping.ts?raw';
import x12 from '../../../../packages/test-fixtures/mappings/samples/x12-demo-to-xml/mapping.ts?raw';
import { graphToScript } from '../emit.ts';
import { type FlowKind, graphToFlow } from '../flow.ts';
import { scriptToGraph } from '../parse.ts';

const SAMPLES: Record<string, string> = {
  'edifact-orders-to-json (section 10)': section10,
  'orders-skip-and-fail': skipFail,
  'csv-orders-to-edifact': csv,
  'x12-demo-to-xml': x12,
};

const COLOURS: Record<FlowKind, string> = {
  read: '#dbeafe',
  context: '#e0e7ff',
  constant: '#f1f5f9',
  function: '#fef3c7',
  variable: '#ecfccb',
  loop: '#fce7f3',
  guard: '#fee2e2',
  action: '#f5f5f4',
  code: '#e5e5e5',
  target: '#dcfce7',
};

function App() {
  const [name, setName] = useState(Object.keys(SAMPLES)[0] as string);
  const { nodes, edges, script } = useMemo(() => {
    const graph = scriptToGraph(SAMPLES[name] as string);
    const flow = graphToFlow(graph);
    const nodes: Node[] = flow.nodes.map((n) => ({
      ...n,
      data: { label: n.data.label },
      sourcePosition: Position.Right,
      targetPosition: Position.Left,
      style: {
        background: COLOURS[n.data.kind],
        fontFamily: n.data.kind === 'code' ? 'monospace' : undefined,
        fontSize: 11,
        width: 240,
      },
    }));
    const edges: Edge[] = flow.edges;
    return { nodes, edges, script: graphToScript(graph) };
  }, [name]);

  return (
    <div style={{ display: 'grid', gridTemplateColumns: '2fr 1fr', height: '100vh' }}>
      <div>
        <select value={name} onChange={(e) => setName(e.target.value)} style={{ margin: 8 }}>
          {Object.keys(SAMPLES).map((n) => (
            <option key={n}>{n}</option>
          ))}
        </select>
        <div style={{ height: 'calc(100vh - 48px)' }}>
          <ReactFlow key={name} nodes={nodes} edges={edges} fitView>
            <Background />
            <Controls />
          </ReactFlow>
        </div>
      </div>
      <pre style={{ margin: 0, padding: 8, overflow: 'auto', fontSize: 12, background: '#fafafa' }}>
        {script}
      </pre>
    </div>
  );
}

const root = document.getElementById('root');
if (root) {
  createRoot(root).render(
    <StrictMode>
      <App />
    </StrictMode>,
  );
}
