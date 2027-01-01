// WP-923 the function palette's data (REQ-WEB-023): edges know the input they stand for, every
// function kind can go on the section 10 example's edges and output fields where it takes an
// input, counters go on output fields only, and the form's settings, printed line, order note and
// edit come from the library.
import {
  isEditFailure,
  isParseFailure,
  type MappingGraph,
  printMapping,
  printStep,
  stepAt,
} from '@spur/mapping-graph';
import { parseMapping } from '@spur/mapping-graph/parse';
import { describe, expect, it } from 'vitest';
import { type CanvasEdge, type CanvasNode, graphToCanvas } from '../src/lib/mappings/canvas';
import { type PaletteKind, paletteFields, paletteSpec } from '../src/lib/mappings/canvas-forms';
import {
  inputText,
  insertedMessage,
  orderNote,
  overMessage,
  PALETTE_GROUPS,
  paletteEdit,
  paletteLabel,
  pickedMessage,
  placeMessage,
  planOf,
  previewLine,
  targetName,
  targetRefusal,
  wrapChoices,
} from '../src/lib/mappings/canvas-palette';
import { isAsk, planWrite } from '../src/lib/mappings/canvas-write';
import { SECTION_10_SAMPLE } from './fixtures/section-10-sample';

const graphOf = (source: string): MappingGraph => {
  const g = parseMapping(source);
  if (isParseFailure(g)) throw new Error(g.reason);
  return g;
};
const graph = graphOf(SECTION_10_SAMPLE);
const canvas = graphToCanvas(graph);
const label = (id: string) => canvas.nodes.find((n) => n.id === id)?.label;
const field = (name: string): CanvasNode => {
  const n = canvas.nodes.find((x) => x.kind === 'target' && x.label === name);
  if (!n) throw new Error(`no field ${name}`);
  return n;
};
const edgeInto = (into: string, from: string): CanvasEdge => {
  const e = canvas.edges.find((x) => label(x.target) === into && label(x.source) === from);
  if (!e) throw new Error(`no edge ${from} -> ${into}`);
  return e;
};

/** Settings that make each function kind valid. */
const SETTINGS: Record<PaletteKind, Record<string, string>> = {
  'fmt.date': { from: 'CCYYMMDD', to: 'ISO' },
  'fmt.decimal': { places: '2' },
  'fmt.pad': { length: '10', char: '0', side: 'left' },
  'codes.lookup': { list: 'units', column: '' },
  'codes.reverse': { list: 'units', column: '' },
  'codes.require': { list: 'units', column: '' },
  'counters.next': { key: 'orders', pad: '6', reset: 'never' },
  'state.get': { ns: 'orders' },
};
const KINDS = PALETTE_GROUPS.flatMap((g) => g.kinds);
const spec = (kind: PaletteKind) => {
  const s = paletteSpec(kind, SETTINGS[kind]);
  if ('reason' in s) throw new Error(s.reason);
  return s;
};

describe('WP-923 deliverable 3 the palette lists every function kind, grouped', () => {
  it('WP-923 AC1 REQ-WEB-023 one entry per FunctionSpec kind, labelled as the step form labels it', () => {
    expect(PALETTE_GROUPS.map((g) => g.group)).toEqual([
      'Format',
      'Code lists',
      'Counters and state',
    ]);
    expect(KINDS).toEqual([
      'fmt.date',
      'fmt.decimal',
      'fmt.pad',
      'codes.lookup',
      'codes.reverse',
      'codes.require',
      'counters.next',
      'state.get',
    ]);
    expect(KINDS.map(paletteLabel)).toEqual([
      'Format a date',
      'Round a decimal',
      'Pad text',
      'Look up a code',
      'Look up a code in reverse',
      'Look up a code that must exist',
      'Next counter number',
      'Read saved state',
    ]);
  });
});

describe('WP-923 AC2 edges stand for one input of a mapping line or a variable', () => {
  it('WP-923 AC2 REQ-WEB-023 the edge from the DTM read into fmt.date is the call’s first argument in header · orderDate', () => {
    const e = edgeInto('fmt.date', 'DTM[C507.2005=137] · C507.2380');
    expect(e.wrap).toEqual({
      at: [3],
      field: 'orderDate',
      source: [1],
      target: 'header · orderDate',
    });
    expect(edgeInto('header · orderDate', 'fmt.date').wrap?.source).toEqual([]);
    expect(edgeInto('po', 'BGM · 1004').wrap).toEqual({ at: [1], source: [], target: 'po' });
    expect(edgeInto('header · buyer.id', 'partners.from.code').wrap?.field).toBe('buyer.id');
    // An edge into an action or a guard feeds no mapping line: it has no wrap.
    expect(edgeInto('setBusinessRef', 'po').wrap).toBeUndefined();
  });

  it('WP-923 deliverable 5 place mode offers the whole value or one of its inputs', () => {
    const choices = wrapChoices(canvas, field('header · orderDate'));
    expect(choices.map((c) => [c.label, c.source])).toEqual([
      ['The whole value', []],
      ['The input DTM[C507.2005=137] · C507.2380 into fmt.date', [1]],
    ]);
  });
});

describe('WP-923 AC1 every kind inserts into a section 10 mapping line', () => {
  for (const kind of KINDS) {
    it(`WP-923 AC1 REQ-WEB-023 ${kind}: by edge drop where it takes an input, and by output field drop`, () => {
      const s = spec(kind);
      const onField = { kind: 'field' as const, node: field('lines/line · quantity') };
      expect(targetRefusal(graph, kind, onField)).toBeNull();
      const fieldPlan = planOf(canvas, kind, onField);
      const line = previewLine(graph, fieldPlan, s);
      expect(
        typeof line === 'string' && line.startsWith(`quantity: ctx.${kind}(`),
        String(line),
      ).toBe(true);
      const byField = paletteEdit(graph, fieldPlan, s);
      if (byField.kind === 'write') {
        // A counter replaces a mapped field's value through WP-922's dialog.
        const plan = planWrite(graph, byField.request);
        expect(isAsk(plan)).toBe(true);
        expect(
          targetRefusal(graph, kind, {
            kind: 'edge',
            edge: edgeInto('fmt.date', 'DTM[C507.2005=137] · C507.2380'),
          }),
        ).toBe('Next counter number takes no input: drop it on an output field');
        return;
      }
      if (isEditFailure(byField.result)) throw new Error(byField.result.reason);
      const edited = byField.result;
      expect(printStep(stepAt(edited, [4, 3]) as never)).toContain(`quantity: ctx.${kind}(`);
      const onEdge = {
        kind: 'edge' as const,
        edge: edgeInto('fmt.date', 'DTM[C507.2005=137] · C507.2380'),
      };
      expect(targetRefusal(graph, kind, onEdge)).toBeNull();
      const byEdge = paletteEdit(graph, planOf(canvas, kind, onEdge), s);
      if (byEdge.kind !== 'wrap' || isEditFailure(byEdge.result)) throw new Error('refused');
      const text = printMapping(byEdge.result);
      expect(text).toContain(`ctx.fmt.date(ctx.${kind}(`);
      expect(text).toContain("inn.value('DTM[C507.2005=137]', 'C507.2380')");
    });
  }
});

describe('WP-923 deliverable 4 the form: settings, input, printed line and order', () => {
  it('WP-923 the settings are the step form’s without the name and the input', () => {
    expect(paletteFields('fmt.date', []).map((f) => f.name)).toEqual(['from', 'to']);
    expect(
      paletteFields(
        'codes.lookup',
        [{ code: 'units', name: 'Units', columns: ['edi'] }],
        'units',
      ).map((f) => f.name),
    ).toEqual(['list', 'column']);
    expect(paletteFields('counters.next', []).map((f) => f.name)).toEqual(['key', 'pad', 'reset']);
    expect(paletteFields('state.get', []).map((f) => f.name)).toEqual(['ns']);
    expect(paletteSpec('fmt.decimal', { places: 'x' })).toEqual({
      kind: 'failure',
      reason: 'Places must be a whole number',
    });
    expect(paletteSpec('fmt.date', { from: '', to: 'ISO' })).toEqual({
      kind: 'failure',
      reason: 'From format is needed',
    });
    expect(paletteSpec('counters.next', SETTINGS['counters.next'])).toEqual({
      fn: 'counters.next',
      key: 'orders',
      pad: 6,
      reset: 'never',
    });
    expect(paletteSpec('codes.reverse', { list: 'units', column: 'edi' })).toEqual({
      fn: 'codes.reverse',
      list: 'units',
      column: 'edi',
    });
    expect(paletteSpec('fmt.pad', 'nope')).toEqual({
      kind: 'failure',
      reason: 'The form values are not valid',
    });
  });

  it('WP-923 REQ-SCR-007 Q-770 order-bound functions say the step they run in', () => {
    const plan = planOf(canvas, 'state.get', {
      kind: 'field',
      node: field('header · orderNumber'),
    });
    expect(orderNote(graph, plan, spec('state.get'))).toBe(
      'Order-bound (state (any)): it runs in step 4, in step order.',
    );
    const counter = planOf(canvas, 'counters.next', {
      kind: 'field',
      node: field('header · orderNumber'),
    });
    expect(orderNote(graph, counter, spec('counters.next'))).toBe(
      'Order-bound (counter orders): it runs in step 4, in step order.',
    );
    expect(orderNote(graph, { ...plan, kind: 'fmt.pad' }, spec('fmt.pad'))).toBeNull();
    expect(orderNote(graph, plan, null)).toBe(
      'Order-bound (state): it runs in step 4, in step order.',
    );
    expect(inputText(graph, plan)).toBe('po');
    expect(inputText(graph, counter)).toBe('None: it gives the next number of its counter');
    expect(previewLine(graph, plan, spec('state.get'))).toBe(
      "orderNumber: ctx.state.get('orders', po),",
    );
    const variable = planOf(canvas, 'fmt.pad', {
      kind: 'edge',
      edge: edgeInto('po', 'BGM · 1004'),
    });
    expect(previewLine(graph, variable, spec('fmt.pad'))).toBe(
      "const po = ctx.fmt.pad(inn.require('BGM', '1004'), 10, '0');",
    );
  });

  it('WP-923 refusals: a step that is not a field, a number input, a bad setting', () => {
    const loop = canvas.nodes.find((n) => n.kind === 'loop') as CanvasNode;
    expect(targetRefusal(graph, 'fmt.date', { kind: 'field', node: loop })).toBe(
      'only an output field or an edge takes a function',
    );
    const guardEdge = edgeInto('setBusinessRef', 'po');
    expect(targetRefusal(graph, 'fmt.date', { kind: 'edge', edge: guardEdge })).toBe(
      'that edge does not feed a mapping line or a variable',
    );
    const plan = planOf(canvas, 'fmt.decimal', {
      kind: 'field',
      node: field('header · orderNumber'),
    });
    const bad = previewLine(graph, plan, { fn: 'fmt.decimal', places: 999 });
    expect(bad).toEqual({ kind: 'failure', reason: 'Places must be a whole number from 0 to 512' });
  });
});

describe('WP-923 deliverable 6 announcements', () => {
  it('WP-923 AC6 REQ-WEB-007 pick-up, target, refusal, place mode and result', () => {
    const node = field('header · orderDate');
    expect(pickedMessage('fmt.date')).toBe(
      'Picked up Format a date. Drop it on an edge or an output field; Escape puts it back.',
    );
    const name = targetName(canvas, { kind: 'field', node });
    expect(overMessage('fmt.date', name, null)).toBe(
      'Format a date over header · orderDate in step 4.',
    );
    const edge = edgeInto('fmt.date', 'DTM[C507.2005=137] · C507.2380');
    expect(targetName(canvas, { kind: 'edge', edge })).toBe(
      'the edge from DTM[C507.2005=137] · C507.2380 to fmt.date in step 4',
    );
    expect(overMessage('counters.next', 'x', 'it takes no input')).toBe(
      'Next counter number cannot go on x: it takes no input.',
    );
    expect(placeMessage('fmt.pad')).toContain('Place mode for Pad text');
    expect(insertedMessage(planOf(canvas, 'fmt.date', { kind: 'field', node }))).toBe(
      'Inserted Format a date into step 4: header · orderDate.',
    );
  });
});
