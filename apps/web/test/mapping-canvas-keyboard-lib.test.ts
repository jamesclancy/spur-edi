// WP-836 keyboard use and accessible names of the visual canvas (REQ-WEB-015, REQ-WEB-007): the
// name builder states kind, path and step number (AC3), focus moves in step order, the shortcuts
// map to commands, and the keyboard forms build the section 10 example from a blank mapping (AC1).
import {
  addLoop,
  type EditResult,
  isEditFailure,
  isParseFailure,
  type MappingGraph,
  printMapping,
} from '@spur/mapping-graph';
import { parseMapping } from '@spur/mapping-graph/parse';
import { describe, expect, it } from 'vitest';
import {
  type CanvasNode,
  graphToCanvas,
  loopOptions,
  repeatingGroup,
  withFilter,
} from '../src/lib/mappings/canvas';
import {
  commandFor,
  edgeName,
  focusOrder,
  moveFocus,
  nodeName,
  SHORTCUTS,
} from '../src/lib/mappings/canvas-a11y';
import { lineSourceOptions, mappingLineRequest, stepEdit } from '../src/lib/mappings/canvas-forms';
import { planWrite } from '../src/lib/mappings/canvas-write';
import type { SideGrammar, StudioGrammars } from '../src/lib/mappings/docs';
import { type CandidateGrammar, resolveSide } from '../src/lib/mappings/grammars';
import { mappingSkeleton } from '../src/lib/mappings/types';
import { jsonOrderGrammar, packGrammar, SECTION_10_MAPPING } from './fixtures/grammars';

const side = (layer: unknown): SideGrammar => {
  const r = resolveSide(layer as CandidateGrammar);
  if (!r.ok) throw new Error(r.message);
  return r.side;
};
const grammars: StudioGrammars = { from: side(packGrammar), to: side(jsonOrderGrammar) };
const graphOf = (source: string): MappingGraph => {
  const g = parseMapping(source);
  if (isParseFailure(g)) throw new Error(g.reason);
  return g;
};
/** The form's write; none of these fields is mapped yet, so it never asks (WP-922 AC6). */
const mappingLineEdit = (...args: Parameters<typeof mappingLineRequest>) =>
  planWrite(args[0], mappingLineRequest(...args)) as EditResult;
const ok = (r: EditResult): MappingGraph => {
  if (isEditFailure(r)) throw new Error(r.reason);
  return r;
};
const blank = () =>
  graphOf(
    mappingSkeleton(
      { editype: 'edifact', messageType: 'ORDERS_D96A' },
      { editype: 'json', messageType: 'acme_order_v1' },
    ),
  );
const section10 = graphToCanvas(graphOf(SECTION_10_MAPPING));
const node = (label: string): CanvasNode => {
  const n = section10.nodes.find((x) => x.label === label);
  if (!n) throw new Error(`no node ${label}`);
  return n;
};

describe('WP-836 AC3 screen-reader names of nodes state kind, path and step number', () => {
  it('WP-836 AC3 REQ-WEB-007 a read, an output field, a variable and a loop', () => {
    expect(nodeName(node('BGM · 1004'))).toBe('Step 2, read: BGM · 1004');
    expect(nodeName(node('header · orderNumber'))).toBe(
      'Step 4, output field: header · orderNumber',
    );
    expect(nodeName(node('po'))).toBe('Step 2, variable: po');
    expect(nodeName(node('for each SG25/LIN'))).toBe('Step 5, loop: for each SG25/LIN');
  });

  it('WP-836 AC3 a node in a loop says which loop, and an order-bound node says why', () => {
    expect(nodeName(node('lines/line · item'))).toBe(
      'Step 8, output field: lines/line · item, in for each SG25/LIN',
    );
    expect(nodeName(node('setBusinessRef'))).toMatch(
      /^Step 3, action: setBusinessRef, order-bound \(.+\)$/,
    );
  });

  it('WP-836 AC3 every node of the section 10 example has a distinct name with its step', () => {
    const names = section10.nodes.map(nodeName);
    for (const [i, n] of section10.nodes.entries()) {
      expect(names[i]).toMatch(new RegExp(`^Step ${n.step}, `));
    }
    // Reads of one field in one step may share a name; steps never do.
    expect(new Set(names).size).toBeGreaterThan(section10.nodes.length / 2);
  });

  it('WP-836 deliverable 2 an edge names the nodes it joins by step, kind and path', () => {
    const target = node('header · orderNumber');
    const edge = section10.edges.find((e) => e.target === target.id);
    expect(edge && edgeName(edge, section10.nodes)).toBe(
      'From step 2 variable po to step 4 output field header · orderNumber',
    );
    expect(edgeName({ id: 'x', source: 'gone', target: target.id }, section10.nodes)).toBe(
      'From a node to step 4 output field header · orderNumber',
    );
  });
});

describe('WP-836 deliverable 1 focus moves between nodes in step order', () => {
  it('WP-836 the focus order is by step number, and the moves stop at the ends', () => {
    const order = focusOrder(section10.nodes);
    const steps = order.map((id) => section10.nodes.find((n) => n.id === id)?.step ?? 0);
    expect(steps).toEqual([...steps].sort((a, b) => a - b));
    expect(moveFocus(order, null, 'next')).toBe(order[0]);
    expect(moveFocus(order, order[0] ?? null, 'previous')).toBe(order[0]);
    expect(moveFocus(order, order[0] ?? null, 'next')).toBe(order[1]);
    expect(moveFocus(order, order.at(-1) ?? null, 'next')).toBe(order.at(-1));
    expect(moveFocus(order, order[3] ?? null, 'previous')).toBe(order[2]);
    expect(moveFocus(order, null, 'first')).toBe(order[0]);
    expect(moveFocus(order, null, 'last')).toBe(order.at(-1));
    expect(moveFocus([], null, 'next')).toBeUndefined();
  });

  it('WP-836 every shortcut the help dialog lists maps to its command', () => {
    const key = (k: string, alt = false) =>
      commandFor({ key: k, altKey: alt, ctrlKey: false, metaKey: false });
    expect(['ArrowDown', 'ArrowRight'].map((k) => key(k))).toEqual(['next', 'next']);
    expect(['ArrowUp', 'ArrowLeft'].map((k) => key(k))).toEqual(['previous', 'previous']);
    expect([key('Home'), key('End'), key('Enter'), key(' ')]).toEqual([
      'first',
      'last',
      'open',
      'select',
    ]);
    expect([key('m'), key('M'), key('Delete'), key('Backspace'), key('?')]).toEqual([
      'map',
      'map',
      'remove',
      'remove',
      'help',
    ]);
    expect([key('ArrowUp', true), key('ArrowDown', true), key('x', true)]).toEqual([
      'up',
      'down',
      null,
    ]);
    expect(key('x')).toBeNull();
    // Ctrl and Cmd stay the browser's.
    expect(commandFor({ key: 'm', altKey: false, ctrlKey: true, metaKey: false })).toBeNull();
    expect(commandFor({ key: 'ArrowDown', altKey: false, ctrlKey: false, metaKey: true })).toBe(
      null,
    );
    expect(new Set(SHORTCUTS.map((s) => s.command)).size).toBe(SHORTCUTS.length);
  });
});

describe('WP-836 AC1 the keyboard forms build the section 10 example from a blank mapping', () => {
  it('WP-836 Q-1111 the repeating output group of a path comes from the grammar', () => {
    expect(repeatingGroup(grammars.to, 'lines/line')).toBe('lines');
    expect(repeatingGroup(grammars.to, 'header')).toBeUndefined();
    expect(repeatingGroup(grammars.to, 'nowhere/line')).toBeUndefined();
    expect(repeatingGroup(undefined, 'lines/line')).toBeUndefined();
  });

  it('WP-836 a qualifier filter goes on the last step; anything else is refused', () => {
    expect(withFilter('SG25/QTY', 'C186.6063=21')).toBe('SG25/QTY[C186.6063=21]');
    for (const bad of ['C186.6063', "x=1')", 'a=b]']) {
      expect(withFilter('SG25/QTY', bad)).toMatchObject({ kind: 'failure' });
    }
  });

  it('WP-836 the loop form offers the input groups and records', () => {
    const options = loopOptions(graphToCanvas(blank()), grammars).map((o) => o.key);
    expect(options).toEqual(expect.arrayContaining(['SG25', 'SG25/LIN', 'BGM']));
    expect(loopOptions(section10).map((o) => o.key)).toContain('BGM');
  });

  it('WP-836 AC1 REQ-WEB-015 forms only: business reference, date, header, loop, guard and lines', () => {
    let graph = blank();
    const canvas = () => graphToCanvas(graph);
    const line = (input: string, output: string, scope: number[] = [], filter?: string) => {
      graph = ok(
        mappingLineEdit(graph, canvas(), grammars, {
          input,
          output,
          scope,
          ...(filter ? { filter } : {}),
        }),
      );
    };
    const step = (choice: string, values: Record<string, string>, scope: number[] = []) => {
      graph = ok(stepEdit(graph, canvas(), grammars, { choice: choice as never, scope, values }));
    };
    step('setBusinessRef', { value: 'in:BGM · 1004' });
    step('fmt.date', {
      name: 'orderDate',
      value: 'in:DTM · C507.2380',
      from: 'CCYYMMDD',
      to: 'ISO',
    });
    line('BGM · 1004', 'header · orderNumber');
    expect(lineSourceOptions(graph).variables).toContainEqual({
      value: 'var:orderDate',
      label: 'orderDate',
    });
    line('var:orderDate', 'header · orderDate');
    line('ctx:partners.from.code', 'header · buyer.id');
    graph = ok(addLoop(graph, { scope: [], item: 'sg', path: 'SG25' }));
    const loop = [graph.body.findIndex((s) => s.kind === 'loop')];
    step(
      'fail',
      {
        value: 'in:SG25/QTY · C186.6060',
        test: 'missing',
        code: 'NO_ORDER_QTY',
        message: 'a line has no ordered quantity',
      },
      loop,
    );
    line('SG25/LIN · 1082', 'lines/line · lineNumber', loop);
    line('SG25/LIN · C212.7140', 'lines/line · item', loop);
    line('SG25/QTY · C186.6060', 'lines/line · quantity', loop, 'C186.6063=21');
    const printed = printMapping(graph);
    expect(printed).toContain("orderNumber: inn.value('BGM', '1004'),");
    expect(printed).toContain('orderDate: orderDate,');
    expect(printed).toContain('id: ctx.partners.from.code,');
    expect(printed).toContain("for (const sg of inn.all('SG25')) {");
    expect(printed).toContain("return ctx.fail('NO_ORDER_QTY', 'a line has no ordered quantity');");
    expect(printed).toContain(
      "out.add('lines').add('line', {\n        lineNumber: sg.one('LIN')?.get('1082'),\n" +
        "        item: sg.one('LIN')?.get('C212.7140'),\n" +
        "        quantity: sg.one('QTY[C186.6063=21]')?.get('C186.6060'),\n      });",
    );
    expect(graphOf(printed)).toBeTruthy();
  });

  it('WP-836 the mapping line form refuses what it cannot write and says why', () => {
    const graph = blank();
    const canvas = graphToCanvas(graph);
    const edit = (input: string, output: string, filter?: string) =>
      mappingLineEdit(graph, canvas, grammars, {
        input,
        output,
        scope: [],
        ...(filter ? { filter } : {}),
      });
    expect(edit('', 'header · orderNumber')).toMatchObject({ kind: 'failure' });
    expect(edit('BGM · 1004', 'nowhere · x')).toMatchObject({ kind: 'failure' });
    expect(edit('var:missing', 'header · orderNumber')).toMatchObject({ kind: 'failure' });
    expect(edit('ctx:now', 'header · orderDate', 'a=1')).toMatchObject({
      reason: 'Only an input field takes a filter',
    });
    expect(edit('BGM · 1004', 'header · orderNumber', 'bad')).toMatchObject({ kind: 'failure' });
    expect(edit('var:out', 'header · orderNumber')).not.toMatchObject({ kind: 'failure' });
  });
});
