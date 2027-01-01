// WP-924b movable nodes on the canvas (REQ-WEB-025, Q-1170): the canvas places a node at its
// stored position when its key has one (deliverable 1), a move or a nudge goes through
// setPositions with every node key in step order (Q-1211) and changes only the layout block, the
// keyboard alternative is Shift+arrow (deliverable 3, WCAG 2.5.7), the status line's words
// (deliverable 5), the layout warning's words (deliverable 4, Q-1212) and the guide's section
// (deliverable 7).
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  isEditFailure,
  isNodeKey,
  isParseFailure,
  type MappingGraph,
  moveStep,
  printMapping,
  resetPositions,
  setPositions,
} from '@spur/mapping-graph';
import { parseMapping } from '@spur/mapping-graph/parse';
import { describe, expect, it } from 'vitest';
import { graphToCanvas } from '../src/lib/mappings/canvas';
import { commandFor, focusOrder, SHORTCUTS } from '../src/lib/mappings/canvas-a11y';
import {
  canResetLayout,
  GRID,
  LAYOUT_RESET_MESSAGE,
  layoutWarningOf,
  layoutWarningText,
  movedNodeMessage,
  moveNode,
  nudgeNode,
  nudgeOf,
} from '../src/lib/mappings/canvas-layout';
import { SECTION_10_SAMPLE } from './fixtures/section-10-sample';

const graphOf = (source: string): MappingGraph => {
  const g = parseMapping(source);
  if (isParseFailure(g)) throw new Error(g.reason);
  return g;
};
const graph = graphOf(SECTION_10_SAMPLE);
const canvas = graphToCanvas(graph);
const byLabel = (c: ReturnType<typeof graphToCanvas>, label: string) => {
  const n = c.nodes.find((x) => x.label === label);
  if (!n) throw new Error(`no node ${label}`);
  return n;
};
const ORDER_DATE = 'header · orderDate';
const must = (result: ReturnType<typeof moveNode>): MappingGraph => {
  if (isEditFailure(result)) throw new Error(result.reason);
  return result;
};
/** The lines of `after` that are not lines of `before`, and the other way round. */
const changedLines = (before: string, after: string) => {
  const a = before.split('\n');
  const b = after.split('\n');
  return { added: b.filter((l) => !a.includes(l)), removed: a.filter((l) => !b.includes(l)) };
};

describe('WP-924b deliverable 1 stored positions place the nodes', () => {
  it('WP-924b REQ-WEB-025 every node has a node key, unique on the canvas', () => {
    const keys = canvas.nodes.map((n) => n.key);
    expect(keys.every(isNodeKey)).toBe(true);
    expect(new Set(keys).size).toBe(keys.length);
  });

  it('WP-924b AC3 a node with a stored position takes it; the others take the computed layout', () => {
    const date = byLabel(canvas, ORDER_DATE);
    const keys = canvas.nodes.map((n) => n.key);
    const moved = setPositions(graph, { [date.key]: { x: 1234, y: -56 } }, keys);
    if (isEditFailure(moved)) throw new Error(moved.reason);
    const placed = graphToCanvas(moved);
    expect(byLabel(placed, ORDER_DATE).position).toEqual({ x: 1234, y: -56 });
    for (const n of placed.nodes.filter((x) => x.label !== ORDER_DATE)) {
      expect(n.position, n.label).toEqual(canvas.nodes.find((x) => x.id === n.id)?.position);
    }
  });

  it('WP-924b deliverable 1 stored positions never change step numbers or focus order', () => {
    const keys = canvas.nodes.map((n) => n.key);
    const far = Object.fromEntries(keys.map((k, i) => [k, { x: -i * 100, y: -i * 50 }]));
    const moved = setPositions(graph, far, keys);
    if (isEditFailure(moved)) throw new Error(moved.reason);
    const placed = graphToCanvas(moved);
    expect(placed.nodes.map((n) => [n.id, n.step])).toEqual(
      canvas.nodes.map((n) => [n.id, n.step]),
    );
    expect(focusOrder(placed.nodes)).toEqual(focusOrder(canvas.nodes));
  });

  it('WP-924b AC3 keys survive a step move and an edit of another step', () => {
    const header = byLabel(canvas, ORDER_DATE).at;
    const swapped = moveStep(graph, header, (header.at(-1) as number) - 1);
    if (isEditFailure(swapped)) throw new Error(swapped.reason);
    expect(new Set(graphToCanvas(swapped).nodes.map((n) => n.key))).toEqual(
      new Set(canvas.nodes.map((n) => n.key)),
    );
    // Another step's text changes: the header write and the loop keep their keys.
    const edited = graphOf(SECTION_10_SAMPLE.replace('ctx.setBusinessRef(po);', "ctx.log('po');"));
    const kept = new Set(graphToCanvas(edited).nodes.map((n) => n.key));
    for (const label of [
      ORDER_DATE,
      'header · orderNumber',
      'for each SG25',
      'lines/line · item',
    ]) {
      expect(kept.has(byLabel(canvas, label).key), label).toBe(true);
    }
  });

  it('WP-924b deliverable 1 the same read in two steps gets two keys', () => {
    const reads = canvas.nodes.filter((n) => n.kind === 'read' && n.label === 'SG25/LIN · 1082');
    expect(reads).toHaveLength(2);
    expect(reads[0]?.key).not.toBe(reads[1]?.key);
  });
});

describe('WP-924b deliverable 2 a move changes only the layout block', () => {
  it('WP-924b AC1 REQ-WEB-025 a move adds only the block, at the end of the script', () => {
    const date = byLabel(canvas, ORDER_DATE);
    const moved = must(moveNode(graph, canvas, date.id, { x: 100.4, y: 203.6 }));
    expect(moved.positions).toEqual({ [date.key]: { x: 100, y: 204 } });
    const text = printMapping(moved, { original: SECTION_10_SAMPLE });
    expect(text.startsWith(SECTION_10_SAMPLE)).toBe(true);
    const { added, removed } = changedLines(SECTION_10_SAMPLE, text);
    expect(removed).toEqual([]);
    expect(added.filter((l) => l !== '')).toHaveLength(1);
    expect(added.join('')).toMatch(/^\/\* spur-layout v1 \{"nodes":\{"[0-9a-f]{16}":\[100,204\]\}/);
  });

  it('WP-924b Q-1211 a move passes every canvas key, so positions of nodes that are gone drop', () => {
    const date = byLabel(canvas, ORDER_DATE);
    const gone = 'ffffffffffffffff';
    const seeded = setPositions(graph, { [gone]: { x: 1, y: 1 } }, [gone]);
    if (isEditFailure(seeded)) throw new Error(seeded.reason);
    const moved = must(moveNode(seeded, canvas, date.id, { x: 5, y: 5 }));
    expect(Object.keys(moved.positions ?? {})).toEqual([date.key]);
  });

  it('WP-924b a second move rewrites only the block line', () => {
    const date = byLabel(canvas, ORDER_DATE);
    const first = printMapping(must(moveNode(graph, canvas, date.id, { x: 0, y: 0 })), {
      original: SECTION_10_SAMPLE,
    });
    const g = graphOf(first);
    const second = printMapping(must(moveNode(g, graphToCanvas(g), date.id, { x: 32, y: 0 })), {
      original: first,
    });
    const { added, removed } = changedLines(first, second);
    expect(removed).toHaveLength(1);
    expect(added).toHaveLength(1);
    expect(removed[0]).toMatch(/^\/\* spur-layout v1 /);
    expect(added[0]).toMatch(/^\/\* spur-layout v1 .*\[32,0\]/);
  });

  it('WP-924b AC3 Q-1211 moving node B keeps the stored position of node A, in step order', () => {
    const a = byLabel(canvas, 'header · orderNumber');
    const b = byLabel(canvas, 'lines/line · item');
    const first = printMapping(must(moveNode(graph, canvas, a.id, { x: 16, y: 32 })), {
      original: SECTION_10_SAMPLE,
    });
    const g = graphOf(first);
    const second = printMapping(must(moveNode(g, graphToCanvas(g), b.id, { x: 48, y: 64 })), {
      original: first,
    });
    const both = graphOf(second);
    expect(both.positions).toEqual({ [a.key]: { x: 16, y: 32 }, [b.key]: { x: 48, y: 64 } });
    expect(Object.keys(both.positions ?? {})).toEqual([a.key, b.key]);
    const placed = graphToCanvas(both);
    expect(byLabel(placed, 'header · orderNumber').position).toEqual({ x: 16, y: 32 });
    expect(byLabel(placed, 'lines/line · item').position).toEqual({ x: 48, y: 64 });
  });

  it('WP-924b a move of an unknown node is refused', () => {
    expect(moveNode(graph, canvas, 'nowhere', { x: 0, y: 0 })).toMatchObject({ kind: 'failure' });
    expect(nudgeNode(graph, canvas, 'nowhere', 'left')).toMatchObject({ kind: 'failure' });
  });

  it('WP-924b AC1 a reset removes the block and gives the script back byte for byte', () => {
    const date = byLabel(canvas, ORDER_DATE);
    const first = printMapping(must(moveNode(graph, canvas, date.id, { x: 0, y: 0 })), {
      original: SECTION_10_SAMPLE,
    });
    const g = graphOf(first);
    expect(printMapping(resetPositions(g), { original: first })).toBe(SECTION_10_SAMPLE);
  });
});

describe('WP-924b deliverable 3 the keyboard and single-pointer alternative', () => {
  it('WP-924b AC5 WCAG 2.5.7 a nudge moves the node one grid step from where it is', () => {
    const date = byLabel(canvas, ORDER_DATE);
    const { x, y } = date.position;
    const right = must(nudgeNode(graph, canvas, date.id, 'right'));
    expect(right.positions?.[date.key]).toEqual({ x: x + GRID, y });
    const c = graphToCanvas(right);
    const up = must(nudgeNode(right, c, date.id, 'up'));
    expect(up.positions?.[date.key]).toEqual({ x: x + GRID, y: y - GRID });
    expect(must(nudgeNode(up, graphToCanvas(up), date.id, 'left')).positions?.[date.key]).toEqual({
      x,
      y: y - GRID,
    });
    expect(must(nudgeNode(graph, canvas, date.id, 'down')).positions?.[date.key]).toEqual({
      x,
      y: y + GRID,
    });
  });

  it('WP-924b AC5 Shift+arrow keys are the nudge command, and plain arrows still move focus', () => {
    const key = (k: string, shiftKey: boolean) =>
      commandFor({ key: k, shiftKey, altKey: false, ctrlKey: false, metaKey: false });
    for (const k of ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown']) {
      expect(key(k, true), k).toBe('nudge');
    }
    expect(key('ArrowDown', false)).toBe('next');
    expect(key('ArrowLeft', false)).toBe('previous');
    expect(key('?', true)).toBe('help');
    expect(nudgeOf('ArrowLeft')).toBe('left');
    expect(nudgeOf('ArrowRight')).toBe('right');
    expect(nudgeOf('ArrowUp')).toBe('up');
    expect(nudgeOf('ArrowDown')).toBe('down');
    expect(nudgeOf('Enter')).toBeNull();
  });

  it('WP-924b AC5 SHORTCUTS lists the nudge', () => {
    expect(SHORTCUTS.find((s) => s.command === 'nudge')).toEqual({
      keys: 'Shift+arrow keys',
      command: 'nudge',
      does: 'Move the node one grid step on the canvas',
    });
    expect(new Set(SHORTCUTS.map((s) => s.command)).size).toBe(SHORTCUTS.length);
  });
});

describe('WP-924b deliverables 4 and 5 the words on the canvas', () => {
  it('WP-924b AC5 a move is announced by the node it moved', () => {
    expect(movedNodeMessage(byLabel(canvas, 'header · orderNumber'))).toBe(
      'Moved node Step 4, output field: header · orderNumber',
    );
    expect(movedNodeMessage(byLabel(canvas, 'header · orderNumber'), 3)).toBe(
      'Moved node Step 4, output field: header · orderNumber. 3 node positions were dropped to keep the layout under 64 KiB.',
    );
    expect(LAYOUT_RESET_MESSAGE).toBe('Layout reset');
  });

  it('WP-924b AC4 the warning says "ignored" once, also when the reason says it', () => {
    expect(layoutWarningText('the saved layout is over 64 KiB, so it is ignored')).toBe(
      'The saved layout is ignored: the saved layout is over 64 KiB. The canvas shows the computed layout. The next node move or Reset layout rewrites it.',
    );
  });

  it('WP-924b AC4 the warning says the layout is ignored and why, and what rewrites it', () => {
    const text = layoutWarningText(
      'the saved layout was changed by hand (its checksum does not match)',
    );
    expect(text).toBe(
      'The saved layout is ignored: the saved layout was changed by hand (its checksum does not match). The canvas shows the computed layout. The next node move or Reset layout rewrites it.',
    );
  });

  it('WP-924b Q-1212 a misplaced or second layout comment must be removed by hand', () => {
    for (const [warning, why] of [
      [
        'the script has more than one spur-layout comment, so the layout is ignored',
        'the script has more than one spur-layout comment.',
      ],
      [
        'the spur-layout comment must be at the end of the script, on its own line after the default export, so it is ignored',
        'the spur-layout comment must be at the end of the script, on its own line after the default export.',
      ],
    ] as const) {
      const text = layoutWarningText(warning);
      expect(text).toContain(`The saved layout is ignored: ${why}`);
      expect(text.match(/ignored/g)).toHaveLength(1);
      expect(text).toContain(
        'Remove the extra spur-layout comment in the Code tab: a node move or Reset layout never removes it.',
      );
      expect(text).not.toContain('rewrites it');
    }
  });

  it('WP-924b AC4 the warning shows until a move or a reset replaces the block; an extra comment keeps it', () => {
    const date = byLabel(canvas, ORDER_DATE);
    const text = printMapping(must(moveNode(graph, canvas, date.id, { x: 0, y: 0 })), {
      original: SECTION_10_SAMPLE,
    });
    const broken = graphOf(text.replace(/"sum":"[0-9a-f]{8}"/, '"sum":"00000000"'));
    expect(layoutWarningOf(graph)).toBeUndefined();
    expect(layoutWarningOf(broken)).toBe(broken.layoutWarning);
    expect(
      layoutWarningOf(must(moveNode(broken, canvas, date.id, { x: 0, y: 0 }))),
    ).toBeUndefined();
    expect(layoutWarningOf(resetPositions(broken))).toBeUndefined();
    const doubled = graphOf(
      text.replace('map(inn, ctx) {', 'map(inn, ctx) {\n    /* spur-layout v1 {} */'),
    );
    expect(layoutWarningOf(doubled)).toMatch(/more than one/);
    expect(layoutWarningOf(resetPositions(doubled))).toBe(doubled.layoutWarning);
  });

  it('WP-924b deliverable 3 Reset layout is offered when the script has a block, usable or not', () => {
    expect(canResetLayout(graph)).toBe(false);
    const date = byLabel(canvas, ORDER_DATE);
    const text = printMapping(must(moveNode(graph, canvas, date.id, { x: 0, y: 0 })), {
      original: SECTION_10_SAMPLE,
    });
    expect(canResetLayout(graphOf(text))).toBe(true);
    const broken = graphOf(text.replace(/"sum":"[0-9a-f]{8}"/, '"sum":"00000000"'));
    expect(broken.layoutWarning).toBeDefined();
    expect(canResetLayout(broken)).toBe(true);
    expect(canResetLayout(resetPositions(graphOf(text)))).toBe(false);
  });
});

describe('WP-924b deliverable 7 the guide', () => {
  const guide = readFileSync(resolve(process.cwd(), '../../docs/guide/mappings/visual.md'), 'utf8');

  it('WP-924b AC5 the guide has a "Tidying the layout" section', () => {
    const section = guide.split('## Tidying the layout')[1]?.split('\n## ')[0] ?? '';
    for (const words of [
      'spur-layout',
      'end of the script',
      'version',
      'config bundle',
      'save',
      'publish',
      'ignore',
      'warning',
      'Reset layout',
      'Move node',
      'Shift',
      'Viewer',
    ]) {
      expect(section, words).toContain(words);
    }
    expect(section).not.toMatch(/\b(WP|Q|CR)-\d/);
  });
});
