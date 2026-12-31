// WP-833 the visual canvas's data (REQ-WEB-015): the section 10 example as read, target, variable
// and loop nodes numbered in step order (AC1), with a computed layout by kind (deliverable 4), and
// the edits a drop or a connection makes (AC2, AC3) and the moves the step list offers (AC4).
import {
  addWrite,
  isEditFailure,
  isParseFailure,
  type MappingGraph,
  printMapping,
  readField,
} from '@spur/mapping-graph';
import { parseMapping } from '@spur/mapping-graph/parse';
import { describe, expect, it } from 'vitest';
import {
  type CanvasNode,
  canConnect,
  connectRequest,
  dropRequest,
  fieldOptions,
  fieldRequest,
  graphToCanvas,
  parseHandleData,
  scopeOptions,
} from '../src/lib/mappings/canvas';
import { isAsk, planWrite, writeChoice } from '../src/lib/mappings/canvas-write';
import { HANDLE_MIME } from '../src/lib/mappings/handles';
import { SECTION_10_SAMPLE } from './fixtures/section-10-sample';

const graphOf = (source: string): MappingGraph => {
  const g = parseMapping(source);
  if (isParseFailure(g)) throw new Error(g.reason);
  return g;
};
const graph = graphOf(SECTION_10_SAMPLE);
const canvas = graphToCanvas(graph);

// The Q-1011 drops as they were before WP-922: a mapped field is replaced, the dialog's Replace.
const replacing = (g: MappingGraph, request: Parameters<typeof planWrite>[1]) => {
  const plan = planWrite(g, request);
  return isAsk(plan) ? writeChoice(g, plan, { mode: 'replace' }) : plan;
};
const dropWrite = (
  g: MappingGraph,
  ...rest: Parameters<typeof dropRequest> extends [unknown, ...infer R] ? R : never
) => replacing(g, dropRequest(g, ...rest));
const connectWrite = (
  g: MappingGraph,
  ...rest: Parameters<typeof connectRequest> extends [unknown, ...infer R] ? R : never
) => replacing(g, connectRequest(g, ...rest));
const writeField = (
  g: MappingGraph,
  ...rest: Parameters<typeof fieldRequest> extends [unknown, ...infer R] ? R : never
) => replacing(g, fieldRequest(g, ...rest));
const ofKind = (kind: CanvasNode['kind']) =>
  canvas.nodes.filter((n) => n.kind === kind).map((n) => `${n.step} ${n.label}`);
const node = (kind: CanvasNode['kind'], label: string) => {
  const n = canvas.nodes.find((x) => x.kind === kind && x.label === label);
  if (!n) throw new Error(`no ${kind} node ${label}`);
  return n;
};

describe('WP-833 AC1 the section 10 example as canvas nodes', () => {
  it('WP-833 AC1 REQ-WEB-015 every read, target, variable and loop node of the spike graph, numbered by step', () => {
    // The spike's graphToFlow gives these labels for the four kinds (tools/visual-mapping-spike).
    expect(ofKind('variable')).toEqual(['1 out', '2 po', '6 lin', '7 qty']);
    expect(ofKind('loop')).toEqual(['5 for each SG25']);
    expect(ofKind('target')).toEqual([
      '4 header · orderNumber',
      '4 header · orderDate',
      '4 header · buyer.id',
      '9 lines/line · lineNumber',
      '9 lines/line · item',
      '9 lines/line · quantity',
    ]);
    expect(ofKind('read')).toEqual([
      '2 BGM · 1004',
      '4 DTM[C507.2005=137] · C507.2380',
      '6 SG25/LIN',
      '7 SG25/QTY[C186.6063=21]',
      '8 SG25/LIN · 1082',
      '9 SG25/LIN · 1082',
      '9 SG25/LIN · C212.7140',
      '9 SG25/QTY[C186.6063=21] · C186.6060',
    ]);
    expect(new Set(canvas.nodes.map((n) => n.id)).size).toBe(canvas.nodes.length);
  });

  it('WP-833 AC1 edges run from reads through variables to output fields, past functions', () => {
    const has = (from: CanvasNode, to: CanvasNode) =>
      canvas.edges.some((e) => e.source === from.id && e.target === to.id);
    expect(has(node('read', 'BGM · 1004'), node('variable', 'po'))).toBe(true);
    expect(has(node('variable', 'po'), node('target', 'header · orderNumber'))).toBe(true);
    // WP-834: ctx.fmt.date is a function node between the read and the output field.
    const date = node('function', 'fmt.date');
    expect(has(node('read', 'DTM[C507.2005=137] · C507.2380'), date)).toBe(true);
    expect(has(date, node('target', 'header · orderDate'))).toBe(true);
    expect(has(node('read', 'SG25/LIN'), node('variable', 'lin'))).toBe(true);
    const ids = new Set(canvas.nodes.map((n) => n.id));
    expect(canvas.edges.every((e) => ids.has(e.source) && ids.has(e.target))).toBe(true);
  });

  it('WP-833 deliverable 4 the layout is computed by kind, in step order, with no stored positions', () => {
    const x = (kind: CanvasNode['kind']) =>
      new Set(canvas.nodes.filter((n) => n.kind === kind).map((n) => n.position.x));
    expect([...x('read')]).toEqual([0]);
    expect([...x('variable')]).toEqual([...x('loop')]);
    const [read, variable, target] = [x('read'), x('variable'), x('target')].map(
      (s) => [...s][0] ?? -1,
    );
    expect(read).toBeLessThan(variable as number);
    expect(variable).toBeLessThan(target as number);
    const reads = canvas.nodes.filter((n) => n.kind === 'read');
    expect(reads.map((n) => n.position.y)).toEqual(
      [...reads.map((n) => n.position.y)].sort((a, b) => a - b),
    );
    expect(graphToCanvas(graphOf(SECTION_10_SAMPLE))).toEqual(canvas);
  });

  it('WP-833 AC1 nodes inside the loop carry its scope; the step list numbers every step', () => {
    expect(node('target', 'lines/line · item')).toMatchObject({
      scope: [4],
      loop: 'for each SG25',
    });
    expect(node('target', 'header · orderNumber')).toMatchObject({ scope: [] });
    expect(node('target', 'header · orderNumber').loop).toBeUndefined();
    expect(canvas.steps.map((s) => `${s.number} ${s.depth} ${s.text}`)).toEqual([
      '1 0 const out = ctx.newDoc();',
      "2 0 const po = inn.require('BGM', '1004');",
      '3 0 ctx.setBusinessRef(po);',
      "4 0 out.set('header', { …",
      "5 0 for (const sg of inn.all('SG25')) { …",
      "6 1 const lin = sg.one('LIN');",
      "7 1 const qty = sg.one('QTY[C186.6063=21]');",
      '8 1 if (!lin || !qty) { …',
      "9 1 out.add('lines').add('line', { …",
      '10 0 return out;',
    ]);
  });

  it('WP-833 WP-834 AC1 code steps, returns and effects keep their numbers; part 2 shows them', () => {
    const g = graphOf(`import { defineMapping } from '@spur/mapping-sdk';
export default defineMapping({
  from: { editype: 'edifact', messageType: 'ORDERS_D96A' },
  to: { editype: 'json', messageType: 'acme_order_v1' },
  map(inn, ctx) {
    let n = 0;
    n += 1;
    const out = ctx.newDoc();
    const doc = out.add('lines');
    out.set('header', inn.value('BGM', '1004'));
    make().set('extra', { note: inn.value(ctx.route.code, '1004') });
    for (const x of inn.all(ctx.route.code)) {
      continue;
    }
    return out;
  },
});
`);
    const c = graphToCanvas(g);
    expect(c.nodes.map((n) => `${n.step} ${n.kind} ${n.label}`)).toEqual([
      '1 variable n',
      '2 code n += 1;',
      '3 variable out',
      '4 variable doc',
      '5 read BGM · 1004',
      '5 target header · *',
      '6 read … · 1004',
      '6 target ? · note',
      '7 loop for each …',
      '8 return continue',
      '9 return return out',
    ]);
    expect(c.steps).toHaveLength(9);
    // Paths computed at run time, and writes to an unknown document, cannot be dragged or dropped.
    const at = (label: string) => c.nodes.find((n) => n.label === label);
    expect(at('… · 1004')?.address).toBeUndefined();
    expect(at('? · note')?.address).toBeUndefined();
    expect(at('header · *')?.address).toEqual({ path: 'header' });
    expect(fieldOptions(c).inputs.map((f) => f.label)).toEqual(['BGM · 1004']);
    expect(fieldOptions(c).outputs).toEqual([]);
  });
});

describe('WP-833 AC2 and AC3 drops and connections add a write step', () => {
  it('WP-833 AC2 REQ-WEB-015 dropping BGM 1004 on header orderNumber adds one write at top level', () => {
    const target = node('target', 'header · orderNumber');
    const result = dropWrite(graph, target, { path: 'BGM', field: '1004' });
    const value = readField(graph, [], { path: 'BGM', field: '1004' });
    if (isEditFailure(value)) throw new Error(value.reason);
    expect(result).toEqual(
      addWrite(graph, {
        scope: [],
        to: { path: 'header', field: 'orderNumber' },
        value,
        mode: 'replace',
      }),
    );
    if (isEditFailure(result)) throw new Error(result.reason);
    expect(printMapping(result)).toContain("orderNumber: inn.value('BGM', '1004'),");
  });

  it('WP-833 AC3 REQ-WEB-015 dropping on an output field inside the loop reads relative to the loop item', () => {
    const result = dropWrite(graph, node('target', 'lines/line · item'), {
      path: 'SG25/LIN',
      field: 'C212.7140',
    });
    if (isEditFailure(result)) throw new Error(result.reason);
    expect(printMapping(result)).toContain(
      // Q-1011: the loop already writes lines/line, so the field joins that write.
      "out.add('lines').add('line', {\n        lineNumber: lin.get('1082'),\n        item: sg.one('LIN')?.get('C212.7140'),",
    );
  });

  it('WP-833 deliverable 3 a read handle connects to an output handle, inside or outside the loop', () => {
    const read = node('read', 'BGM · 1004');
    const inLoop = node('target', 'lines/line · quantity');
    expect(canConnect(canvas, read.id, inLoop.id)).toBe(true);
    expect(canConnect(canvas, node('read', 'SG25/LIN').id, inLoop.id)).toBe(false);
    expect(canConnect(canvas, read.id, node('variable', 'po').id)).toBe(false);
    expect(canConnect(canvas, 'nope', inLoop.id)).toBe(false);
    const inner = connectWrite(graph, canvas, node('read', 'SG25/LIN · C212.7140').id, inLoop.id);
    if (isEditFailure(inner)) throw new Error(inner.reason);
    expect(printMapping(inner)).toContain("quantity: sg.one('LIN')?.get('C212.7140'),");
    const outer = connectWrite(
      graph,
      canvas,
      node('read', 'BGM · 1004').id,
      node('target', 'header · orderDate').id,
    );
    if (isEditFailure(outer)) throw new Error(outer.reason);
    expect(printMapping(outer)).toContain("orderDate: inn.value('BGM', '1004'),");
    expect(isEditFailure(connectWrite(graph, canvas, read.id, 'nope'))).toBe(true);
  });

  it('WP-833 Q-1011 a drop or connection joins the write of the node it lands on, of two to DTM', () => {
    // Review round 3's probe: DTM+137 (order date) and DTM+2 (delivery date) in one scope.
    const dates = graphOf(
      SECTION_10_SAMPLE.replace(
        /(\n\s*)return out;/,
        "$1out.add('DTM', { C507: { '2005': '137', '2380': inn.value('HDR', 'orderDate') } });" +
          "$1out.add('DTM', { C507: { '2005': '2', '2380': inn.value('HDR', 'deliveryDate') } });" +
          '$1return out;',
      ),
    );
    const c = graphToCanvas(dates);
    const targets = c.nodes.filter((n) => n.kind === 'target' && n.label === 'DTM · C507.2380');
    expect(targets).toHaveLength(2);
    const [order, delivery] = targets as [CanvasNode, CanvasNode];
    const fromHdr = { path: 'HDR', field: 'NEWDATE' };
    const dropped = dropWrite(dates, order, fromHdr);
    if (isEditFailure(dropped)) throw new Error(dropped.reason);
    const printed = printMapping(dropped);
    expect(printed).toContain("'2005': '137',\n        '2380': inn.value('HDR', 'NEWDATE'),");
    expect(printed).toContain("'2005': '2',\n        '2380': inn.value('HDR', 'deliveryDate'),");
    const read = c.nodes.find((n) => n.kind === 'read' && n.label === 'BGM · 1004') as CanvasNode;
    const connected = connectWrite(dates, c, read.id, delivery.id);
    if (isEditFailure(connected)) throw new Error(connected.reason);
    expect(printMapping(connected)).toContain(
      "'2005': '137',\n        '2380': inn.value('HDR', 'orderDate'),",
    );
    expect(printMapping(connected)).toContain(
      "'2005': '2',\n        '2380': inn.value('BGM', '1004'),",
    );
    // The keyboard form's options are one per label, so it cannot pick one of the two writes.
    expect(fieldOptions(c).outputs.filter((o) => o.label === 'DTM · C507.2380')).toHaveLength(1);
    const typed = writeField(dates, [], fromHdr, { path: 'DTM', field: 'C507.2380' });
    expect(isEditFailure(typed) && typed.reason).toMatch(/2 steps write DTM/);
  });

  it('WP-833 deliverable 3 drag data from the grammar panes is validated at the boundary', () => {
    expect(parseHandleData(JSON.stringify({ side: 'from', path: 'BGM', field: '1004' }))).toEqual({
      side: 'from',
      path: 'BGM',
      field: '1004',
    });
    for (const bad of [
      '',
      '{',
      '[]',
      JSON.stringify({ side: 'x', path: 'BGM' }),
      JSON.stringify({ side: 'from', path: 3 }),
    ]) {
      expect(parseHandleData(bad), bad).toBeNull();
    }
    expect(HANDLE_MIME).toBe('application/x-spur-grammar-handle');
  });

  it('WP-833 the keyboard form offers the canvas fields and every scope', () => {
    const { inputs, outputs } = fieldOptions(canvas);
    expect(inputs.map((f) => f.label)).toEqual([
      'BGM · 1004',
      'DTM[C507.2005=137] · C507.2380',
      'SG25/LIN · 1082',
      'SG25/LIN · C212.7140',
      'SG25/QTY[C186.6063=21] · C186.6060',
    ]);
    expect(outputs.map((f) => f.label)).toContain('lines/line · quantity');
    expect(scopeOptions(canvas)).toEqual([
      { key: '', scope: [], label: 'Top level' },
      { key: '4', scope: [4], label: 'Step 5: for each SG25' },
    ]);
  });
});

describe('WP-833 AC4 the step list offers only safe moves', () => {
  it('WP-833 AC4 REQ-WEB-015 no step is offered a move past one it depends on, or past the return', () => {
    const row = (n: number) => canvas.steps[n - 1];
    expect(row(1)).toMatchObject({ up: false, down: true, remove: false });
    expect(row(2)).toMatchObject({ up: true, down: false, remove: false });
    expect(row(3)).toMatchObject({ up: false, down: true, remove: true });
    // WP-834: the loop may stop the run (its fail guard), so it no longer crosses the header write.
    expect(row(5)).toMatchObject({ up: false, down: false, remove: true });
    expect(row(7)).toMatchObject({ up: true, down: false });
    // WP-834: the guard never swaps with the line write after it (a guard decides what runs).
    expect(row(8)).toMatchObject({ up: false, down: false });
    expect(row(10)).toMatchObject({ up: false, down: false, remove: false });
  });
});
