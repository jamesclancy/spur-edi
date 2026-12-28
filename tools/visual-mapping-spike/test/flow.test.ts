import { resolveGrammar } from '@spur/grammar';
import { describe, expect, it } from 'vitest';
import { nodeDocs } from '../src/docs.ts';
import { type FlowNode, graphToFlow } from '../src/flow.ts';
import { scriptToGraph } from '../src/parse.ts';
import { ALL_SAMPLE_GRAMMARS, loadSample } from './helpers.ts';

const flowOf = (name: string) => graphToFlow(scriptToGraph(loadSample(name).source));
const labels = (nodes: FlowNode[], kind: FlowNode['data']['kind']) =>
  nodes.filter((n) => n.data.kind === kind).map((n) => n.data.label);

describe('WP-710 deliverable 2 graph to React Flow nodes', () => {
  it('WP-710 AC1 the section 10 example shows its input reads and output fields', () => {
    const { nodes } = flowOf('edifact-orders-to-json');
    expect(labels(nodes, 'read')).toEqual(
      expect.arrayContaining([
        'BGM · 1004',
        'DTM[C507.2005=137] · C507.2380',
        'SG25/LIN · 1082',
        'SG25/LIN · C212.7140',
        'SG25/QTY[C186.6063=21] · C186.6060',
      ]),
    );
    expect(labels(nodes, 'target')).toEqual([
      'header · orderNumber',
      'header · orderDate',
      'header · buyer.id',
      'lines/line · lineNumber',
      'lines/line · item',
      'lines/line · quantity',
    ]);
    expect(labels(nodes, 'function')).toContain('fmt.date');
    expect(labels(nodes, 'context')).toContain('ctx.partners.from.code');
    expect(labels(nodes, 'guard')).toEqual(["fail 'NO_ORDER_QTY'"]);
    expect(labels(nodes, 'loop')).toEqual(['for each SG25']);
  });

  it('WP-710 AC1 an edge runs from each read, through variables and functions, to its field', () => {
    const { nodes, edges } = flowOf('edifact-orders-to-json');
    const id = (label: string) => nodes.find((n) => n.data.label === label)?.id;
    const has = (from: string | undefined, to: string | undefined) =>
      edges.some((e) => e.source === from && e.target === to);
    expect(has(id('BGM · 1004'), id('po'))).toBe(true);
    expect(has(id('po'), id('header · orderNumber'))).toBe(true);
    expect(has(id('fmt.date'), id('header · orderDate'))).toBe(true);
    expect(has(id('DTM[C507.2005=137] · C507.2380'), id('fmt.date'))).toBe(true);
  });

  it('WP-710 AC1 code-only steps appear as code nodes, and every node has a unique id', () => {
    const { nodes, edges } = flowOf('csv-orders-to-edifact');
    expect(labels(nodes, 'code')).toContain('segments += 2;');
    expect(labels(nodes, 'function')).toEqual(
      expect.arrayContaining(['counters.next', 'codes.require', 'codes.lookup']),
    );
    expect(new Set(nodes.map((n) => n.id)).size).toBe(nodes.length);
    const ids = new Set(nodes.map((n) => n.id));
    expect(edges.every((e) => ids.has(e.source) && ids.has(e.target))).toBe(true);
  });

  it('WP-710 AC1 skip and fail guards are shown, and layout puts kinds in columns', () => {
    const { nodes } = flowOf('orders-skip-and-fail');
    expect(labels(nodes, 'guard')).toEqual(['skip', "fail 'NO_BUYER'"]);
    const x = (kind: FlowNode['data']['kind']) =>
      nodes.find((n) => n.data.kind === kind)?.position.x ?? -1;
    expect(x('read')).toBeLessThan(x('function'));
    expect(x('function')).toBeLessThan(x('target'));
  });
});

describe('WP-710 Q-747 grammar documentation feeds the graph (REQ-GRM-018)', () => {
  it('WP-710 Q-747 every read and target of the section 10 graph has grammar docs', () => {
    const grammar = (editype: 'edifact' | 'json', messageType: string) =>
      resolveGrammar({ editype, messageType }, ALL_SAMPLE_GRAMMARS);
    const { nodes } = flowOf('edifact-orders-to-json');
    const docs = nodeDocs(
      nodes,
      grammar('edifact', 'ORDERS_D96A'),
      grammar('json', 'acme_order_v1'),
    );
    const fields = nodes.filter((n) => n.data.kind === 'read' || n.data.kind === 'target');
    expect(fields.filter((n) => !docs.has(n.id)).map((n) => n.data.label)).toEqual([]);
    const bgm = nodes.find((n) => n.data.label === 'BGM · 1004');
    expect(docs.get(bgm?.id ?? '')?.title).toBe('Document reference');
  });

  it('WP-710 Q-747 a path the grammar does not know gets no docs', () => {
    const grammar = resolveGrammar(
      { editype: 'edifact', messageType: 'ORDERS_D96A' },
      ALL_SAMPLE_GRAMMARS,
    );
    const nodes: FlowNode[] = [
      { id: 'a', position: { x: 0, y: 0 }, data: { kind: 'read', label: 'NOPE · 1' } },
      { id: 'b', position: { x: 0, y: 0 }, data: { kind: 'read', label: 'SG25/NOPE' } },
      { id: 'c', position: { x: 0, y: 0 }, data: { kind: 'function', label: 'fmt.date' } },
    ];
    expect(nodeDocs(nodes, grammar, grammar).size).toBe(0);
  });
});
