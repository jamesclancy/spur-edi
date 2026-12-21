import { describe, expect, it } from 'vitest';
import {
  ackLabel,
  COLUMN_WIDTH,
  collapsedId,
  configHref,
  filterTimeline,
  layoutLineage,
  mergeTimeline,
  nodeTitle,
  orderNodes,
  STAGES,
  statusTone,
  supersededBranches,
  traceHref,
  visibleLineage,
} from '../src/lib/trace.ts';
import { MOCK_TRACE, node } from './trace-fixture.ts';

describe('WP-508 AC1 Lineage graph layout', () => {
  it('REQ-WEB-007 AC1 Lineage graph places every trace node, laid out left to right by stage', () => {
    const visible = visibleLineage(MOCK_TRACE, new Set());
    expect(visible.nodes.map((n) => n.id).sort()).toEqual(MOCK_TRACE.nodes.map((n) => n.id).sort());
    expect(visible.edges).toEqual(MOCK_TRACE.edges);
    const layout = layoutLineage(visible);
    expect(layout.size).toBe(MOCK_TRACE.nodes.length);
    for (const n of MOCK_TRACE.nodes) {
      const p = layout.get(n.id);
      expect(p?.column).toBe(STAGES.indexOf(n.stage));
      expect(p?.x).toBe(STAGES.indexOf(n.stage) * COLUMN_WIDTH);
    }
    // Every edge runs left to right.
    for (const e of MOCK_TRACE.edges) {
      expect(layout.get(e.parentId)?.x ?? 0).toBeLessThan(layout.get(e.childId)?.x ?? 0);
    }
    // Two nodes in one stage never share a slot.
    const slots = [...layout.values()].map((p) => `${p.column}:${p.row}`);
    expect(new Set(slots).size).toBe(slots.length);
  });

  it('AC1 Lineage graph orders rows depth first from the root, oldest child first', () => {
    expect(orderNodes(MOCK_TRACE.nodes, MOCK_TRACE.edges).map((n) => n.id)).toEqual([
      'in-file',
      'doc-old',
      'doc-old-out',
      'doc',
      'doc-out',
      'out-file',
    ]);
    const layout = layoutLineage(visibleLineage(MOCK_TRACE, new Set()));
    expect(layout.get('doc-old')?.row).toBe(0);
    expect(layout.get('doc')?.row).toBe(1);
  });

  it('AC1 Lineage graph still places nodes that a cycle leaves without a root', () => {
    const a = node('a', { kind: 'DOCUMENT', direction: 'IN', stage: 'PARSED', status: 'OK' });
    const b = node('b', { kind: 'DOCUMENT', direction: 'OUT', stage: 'TRANSLATED', status: 'OK' });
    const edges = [
      { parentId: 'a', childId: 'b' },
      { parentId: 'b', childId: 'a' },
      { parentId: 'gone', childId: 'a' },
    ];
    expect(orderNodes([a, b], edges).map((n) => n.id)).toEqual(['a', 'b']);
  });

  it('AC1 Lineage graph node cards name kind, status tone and ack state for outbound files', () => {
    const [inFile, , , doc, , outFile] = MOCK_TRACE.nodes as [
      (typeof MOCK_TRACE.nodes)[number],
      ...(typeof MOCK_TRACE.nodes)[number][],
    ];
    expect(nodeTitle(inFile)).toBe('Inbound file orders-4711.edi');
    expect(doc && nodeTitle(doc)).toBe('Inbound document ORDERS PO-4711');
    expect(
      nodeTitle(
        node('x', {
          kind: 'DOCUMENT',
          direction: 'OUT',
          stage: 'TRANSLATED',
          status: 'OK',
          messageType: null,
          businessRef: null,
        }),
      ),
    ).toBe('Outbound document x');
    expect(outFile && ackLabel(outFile)).toBe('Accepted');
    expect(ackLabel(inFile)).toBeNull();
    expect(statusTone('OK')).toBe('success');
    expect(statusTone('ERROR')).toBe('danger');
    expect(statusTone('SUPERSEDED')).toBe('neutral');
  });
});

describe('WP-508 AC4 superseded branches', () => {
  it('AC4 a superseded branch starts at its first superseded node and holds its descendants', () => {
    expect(supersededBranches(MOCK_TRACE)).toEqual([
      { headId: 'doc-old', memberIds: ['doc-old', 'doc-old-out'] },
    ]);
  });

  it('AC4 a collapsed superseded branch folds into one placeholder and expands back', () => {
    const collapsed = visibleLineage(MOCK_TRACE, new Set(['doc-old']));
    expect(collapsed.nodes.map((n) => n.id)).not.toContain('doc-old');
    expect(collapsed.nodes.map((n) => n.id)).not.toContain('doc-old-out');
    expect(collapsed.edges.some((e) => e.parentId === 'doc-old')).toBe(false);
    expect(collapsed.collapsed).toEqual([
      expect.objectContaining({
        id: collapsedId('doc-old'),
        stage: 'PARSED',
        parentIds: ['in-file'],
      }),
    ]);
    const layout = layoutLineage(collapsed);
    expect(layout.get(collapsedId('doc-old'))?.column).toBe(STAGES.indexOf('PARSED'));
    const expanded = visibleLineage(MOCK_TRACE, new Set());
    expect(expanded.nodes).toHaveLength(MOCK_TRACE.nodes.length);
    expect(expanded.collapsed).toEqual([]);
  });

  it('AC4 a head that is not superseded collapses nothing', () => {
    expect(visibleLineage(MOCK_TRACE, new Set(['doc'])).nodes).toHaveLength(6);
  });
});

describe('WP-508 AC3 timeline', () => {
  it('REQ-WEB-008 AC3 timeline lists every event of every node in time order', () => {
    const entries = mergeTimeline(MOCK_TRACE.nodes);
    expect(entries).toHaveLength(MOCK_TRACE.nodes.reduce((sum, n) => sum + n.events.length, 0));
    expect(entries.map((e) => e.message)).toEqual([
      'Received',
      'Parsed (old)',
      'Mapping failed',
      'Reprocessed',
      'Parsed',
      'Translated',
      'Sent',
    ]);
    const times = entries.map((e) => Date.parse(e.at));
    expect(times).toEqual([...times].sort((a, b) => a - b));
    expect(new Set(entries.map((e) => e.key)).size).toBe(entries.length);
  });

  it('AC3 timeline keeps node order for events at the same instant', () => {
    const t = '2026-12-21T08:00:00.000Z';
    const a = node('a', {
      kind: 'FILE',
      direction: 'IN',
      stage: 'RECEIVED',
      status: 'OK',
      events: [{ at: t, level: 'INFO', code: null, message: 'a' }],
    });
    const b = {
      ...a,
      id: 'b',
      events: [{ at: t, level: 'INFO' as const, code: null, message: 'b' }],
    };
    expect(mergeTimeline([a, b]).map((e) => e.message)).toEqual(['a', 'b']);
  });

  it('AC3 timeline filters by node and by level', () => {
    const entries = mergeTimeline(MOCK_TRACE.nodes);
    expect(filterTimeline(entries, {}).length).toBe(entries.length);
    expect(filterTimeline(entries, { nodeId: 'in-file' }).map((e) => e.message)).toEqual([
      'Received',
      'Reprocessed',
    ]);
    expect(filterTimeline(entries, { level: 'ERROR' }).map((e) => e.code)).toEqual([
      'SCRIPT_ERROR',
    ]);
    expect(filterTimeline(entries, { nodeId: 'in-file', level: 'ERROR' })).toEqual([]);
  });
});

describe('WP-508 AC2 links', () => {
  it('AC2 Open any node links to that node trace, and config links carry the id', () => {
    expect(traceHref('acme', 'f7/1')).toBe('/t/acme/trace/f7%2F1');
    expect(configHref('acme', 'routes', 'r 1')).toBe('/t/acme/config/routes?id=r%201');
  });
});
