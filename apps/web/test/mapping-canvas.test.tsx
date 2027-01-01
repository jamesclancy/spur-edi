// @vitest-environment happy-dom
// WP-833 the visual canvas component (REQ-WEB-015) over React Flow, with the section 10 example:
// every node numbered by step (AC1), a grammar field dropped on an output field (AC2, AC3), the
// step list's moves (AC4), the keyboard form, read-only use and axe (REQ-WEB-007).
import { isParseFailure, type MappingGraph, moveStep, printMapping } from '@spur/mapping-graph';
import { parseMapping } from '@spur/mapping-graph/parse';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import axe from 'axe-core';
import { useState } from 'react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { MappingCanvas } from '../src/components/mappings/mapping-canvas';
import { dropRequest, graphToCanvas } from '../src/lib/mappings/canvas';
import { isAsk, planWrite, writeChoice } from '../src/lib/mappings/canvas-write';
import { HANDLE_MIME } from '../src/lib/mappings/handles';
import { SECTION_10_SAMPLE } from './fixtures/section-10-sample';

// React Flow measures nodes and the viewport with ResizeObserver and reads transforms through
// DOMMatrixReadOnly, which happy-dom (no layout) lacks, so both are stubbed. Nodes carry their
// size from the computed layout, so they show without measuring.
beforeAll(() => {
  class Observer {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  vi.stubGlobal('ResizeObserver', Observer);
  class Matrix {
    m22: number;
    constructor(transform?: string) {
      const scale = transform?.match(/scale\(([\d.]+)\)/)?.[1];
      this.m22 = scale === undefined ? 1 : Number(scale);
    }
  }
  vi.stubGlobal('DOMMatrixReadOnly', Matrix);
});
afterEach(cleanup);

const graphOf = (source: string): MappingGraph => {
  const g = parseMapping(source);
  if (isParseFailure(g)) throw new Error(g.reason);
  return g;
};
const graph = graphOf(SECTION_10_SAMPLE);

const cards = () => screen.getAllByTestId('canvas-node');
const card = (label: string) => {
  const found = cards().find((c) => c.dataset.label === label);
  if (!found) throw new Error(`no node ${label}`);
  return found;
};
const dropOn = (el: HTMLElement, data: unknown, types = [HANDLE_MIME]) => {
  const json = JSON.stringify(data);
  const dataTransfer = {
    types,
    getData: (t: string) => (t === HANDLE_MIME ? json : ''),
    dropEffect: '',
  };
  fireEvent.dragOver(el, { dataTransfer });
  fireEvent.drop(el, { dataTransfer });
};
const lastGraph = (fn: ReturnType<typeof vi.fn>): MappingGraph => fn.mock.calls.at(-1)?.[0];
/** WP-922: every canvas output field is mapped, so a drop asks; Replace is Q-1011's join. */
const replace = () =>
  fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Replace' }));

describe('WP-833 AC1 the canvas shows the section 10 graph', () => {
  it('WP-833 AC1 REQ-WEB-015 every read, target, variable and loop node shows, numbered in step order', () => {
    render(<MappingCanvas graph={graph} onChange={vi.fn()} />);
    const expected = graphToCanvas(graph).nodes;
    const shown = cards().map((c) => `${c.dataset.step} ${c.dataset.kind} ${c.dataset.label}`);
    expect(shown).toEqual(expected.map((n) => `${n.step} ${n.kind} ${n.label}`));
    // WP-834 adds function, context, action, guard and return nodes to part 1's four kinds.
    expect(new Set(cards().map((c) => c.dataset.kind))).toEqual(
      new Set([
        'read',
        'variable',
        'loop',
        'target',
        'function',
        'context',
        'action',
        'guard',
        'return',
      ]),
    );
    const bgm = card('BGM · 1004');
    expect(bgm.textContent).toContain('2');
    // WP-836: the name is on React Flow's focusable node element.
    expect(bgm.closest('.react-flow__node')?.getAttribute('aria-label')).toBe(
      'Step 2, read: BGM · 1004',
    );
    expect(card('lines/line · item').textContent).toContain('in for each SG25');
    for (const c of cards()) {
      expect(c.closest('.react-flow__node')?.getAttribute('style')).toContain('visible');
    }
    // Read fields are connectable sources, output fields connectable targets.
    const connectable = document.querySelectorAll('.react-flow__handle.connectable');
    expect(connectable.length).toBe(expected.filter((n) => n.address?.field !== undefined).length);
  });

  it('WP-833 AC1 the step list numbers every step in printed order', () => {
    render(<MappingCanvas graph={graph} onChange={vi.fn()} />);
    const list = screen.getByRole('list', { name: 'Step order' });
    const items = within(list).getAllByRole('listitem');
    expect(items).toHaveLength(10);
    expect(items[0]?.textContent).toContain('1. const out = ctx.newDoc();');
    expect(items[9]?.textContent).toContain('10. return out;');
  });
});

describe('WP-833 AC2 and AC3 dropping an input field on an output field', () => {
  it('WP-833 AC2 REQ-WEB-015 dropping BGM 1004 on header orderNumber adds one write step', () => {
    const onChange = vi.fn();
    render(<MappingCanvas graph={graph} onChange={onChange} />);
    const target = card('header · orderNumber');
    dropOn(target, { side: 'from', path: 'BGM', field: '1004' });
    expect(onChange).not.toHaveBeenCalled();
    replace();
    expect(onChange).toHaveBeenCalledTimes(1);
    const node = graphToCanvas(graph).nodes.find((n) => n.label === 'header · orderNumber');
    const plan = planWrite(
      graph,
      dropRequest(graph, node as never, { path: 'BGM', field: '1004' }),
    );
    if (!isAsk(plan)) throw new Error('a drop on a mapped field asks');
    expect(lastGraph(onChange)).toEqual(writeChoice(graph, plan, { mode: 'replace' }));
    expect(printMapping(lastGraph(onChange))).toContain("orderNumber: inn.value('BGM', '1004'),");
    expect(screen.getByRole('status').textContent).toContain('Replaced header · orderNumber');
  });

  it('WP-833 AC3 REQ-WEB-015 dropping on an output field inside the loop writes relative to the loop item', () => {
    const onChange = vi.fn();
    render(<MappingCanvas graph={graph} onChange={onChange} />);
    dropOn(card('lines/line · item'), { side: 'from', path: 'SG25/LIN', field: '1082' });
    replace();
    expect(printMapping(lastGraph(onChange))).toContain(
      "out.add('lines').add('line', {\n        lineNumber: lin.get('1082'),\n        item: sg.one('LIN')?.get('1082'),",
    );
  });

  it('WP-833 deliverable 3 only input fields dropped on output fields change the graph', () => {
    const onChange = vi.fn();
    render(<MappingCanvas graph={graph} onChange={onChange} />);
    dropOn(card('header · orderNumber'), { side: 'to', path: 'header', field: 'orderDate' });
    dropOn(card('header · orderNumber'), { side: 'from', path: 'BGM' });
    dropOn(card('header · orderNumber'), 'nonsense');
    expect(onChange).not.toHaveBeenCalled();
    expect(screen.getByRole('status').textContent).toContain('Drop an input field');
    dropOn(card('BGM · 1004'), { side: 'from', path: 'BGM', field: '1004' });
    expect(onChange).not.toHaveBeenCalled();
  });

  it('WP-833 deliverable 3 a refused edit leaves the graph and says why', () => {
    const inline = graphOf(`import { defineMapping } from '@spur/mapping-sdk';
export default defineMapping({
  from: { editype: 'edifact', messageType: 'ORDERS_D96A' },
  to: { editype: 'json', messageType: 'acme_order_v1' },
  map(inn, ctx) {
    ctx.newDoc().set('extra', { __proto__: null });
  },
});
`);
    const onChange = vi.fn();
    render(<MappingCanvas graph={inline} onChange={onChange} />);
    dropOn(card('extra · __proto__'), { side: 'from', path: 'BGM', field: '1004' });
    expect(onChange).not.toHaveBeenCalled();
    expect(screen.getByRole('status').textContent).toMatch(/Not changed: .*__proto__/);
  });
});

describe('WP-833 AC4 moving and removing steps', () => {
  it('WP-833 AC4 REQ-WEB-015 a move changes the printed order; moves past a dependency are not offered', async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    render(<MappingCanvas graph={graph} onChange={onChange} />);
    expect(screen.getByRole('button', { name: 'Move step 2 down' })).toHaveProperty(
      'disabled',
      true,
    );
    expect(screen.getByRole('button', { name: 'Move step 3 up' })).toHaveProperty('disabled', true);
    expect(screen.getByRole('button', { name: 'Move step 5 down' })).toHaveProperty(
      'disabled',
      true,
    );
    expect(screen.getByRole('button', { name: 'Move step 10 up' })).toHaveProperty(
      'disabled',
      true,
    );
    await user.click(screen.getByRole('button', { name: 'Move step 3 down' }));
    expect(lastGraph(onChange)).toEqual(moveStep(graph, [2], 3));
    const printed = printMapping(lastGraph(onChange));
    expect(printed.indexOf("out.set('header'")).toBeLessThan(
      printed.indexOf('ctx.setBusinessRef(po)'),
    );
    await user.click(screen.getByRole('button', { name: 'Move step 7 up' }));
    expect(lastGraph(onChange)).toEqual(moveStep(graph, [4, 1], 0));
  });

  it('WP-833 REQ-WEB-007 after Up or Down, focus follows the moved step', async () => {
    const user = userEvent.setup();
    function Stateful() {
      const [g, setG] = useState(graph);
      return <MappingCanvas graph={g} onChange={setG} />;
    }
    render(<Stateful />);
    await user.click(screen.getByRole('button', { name: 'Move step 3 down' }));
    // WP-834: setBusinessRef does not cross the loop (it may stop the run), so focus goes to Up.
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Move step 4 up' }));
    expect(screen.getByRole('status').textContent).toContain('Moved step 3 down');
    // qty becomes the loop's first step: Up is no longer offered, so focus goes to Down.
    await user.click(screen.getByRole('button', { name: 'Move step 7 up' }));
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Move step 6 down' }));
    expect(screen.getByRole('button', { name: 'Remove step 10' })).toHaveProperty('disabled', true);
    // After Remove (step 3 is now the header write), focus goes to the step that took its place.
    await user.click(screen.getByRole('button', { name: 'Remove step 3' }));
    expect(screen.getByRole('status').textContent).toContain('Removed step 3');
    const list = screen.getByRole('list', { name: 'Step order' });
    expect(within(list).getAllByRole('listitem')[2]?.textContent).toContain(
      'ctx.setBusinessRef(po);',
    );
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Remove step 3' }));
  });

  it('WP-833 removing a step nothing depends on; removing a used one is not offered', async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    render(<MappingCanvas graph={graph} onChange={onChange} />);
    expect(screen.getByRole('button', { name: 'Remove step 2' })).toHaveProperty('disabled', true);
    await user.click(screen.getByRole('button', { name: 'Remove step 3' }));
    expect(printMapping(lastGraph(onChange))).not.toContain('setBusinessRef');
    expect(screen.getByRole('status').textContent).toContain('Removed step 3');
  });
});

describe('WP-833 keyboard alternative to drag, read-only and accessibility (REQ-WEB-007)', () => {
  it('WP-833 the add mapping line form writes an input field to an output field in a chosen scope', async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    render(<MappingCanvas graph={graph} onChange={onChange} />);
    const form = screen.getByRole('form', { name: 'Add a mapping line' });
    await user.selectOptions(within(form).getByLabelText('Input field'), 'SG25/LIN · 1082');
    await user.selectOptions(
      within(form).getByLabelText('Output field'),
      'lines/line · lineNumber',
    );
    await user.selectOptions(within(form).getByLabelText('Where'), 'Step 5: for each SG25');
    await user.click(within(form).getByRole('button', { name: 'Add mapping line' }));
    replace();
    expect(printMapping(lastGraph(onChange))).toContain("lineNumber: sg.one('LIN')?.get('1082'),");
  });

  it('WP-833 REQ-WEB-004 without onChange the canvas is read-only', () => {
    render(<MappingCanvas graph={graph} />);
    expect(screen.queryByRole('form', { name: 'Add a mapping line' })).toBeNull();
    expect(screen.queryByRole('button', { name: /Move step/ })).toBeNull();
    dropOn(card('header · orderNumber'), { side: 'from', path: 'BGM', field: '1004' });
    expect(document.querySelectorAll('.react-flow__handle.connectable')).toHaveLength(0);
  });

  it('WP-833 REQ-WEB-007 the canvas, step list and form pass axe with no serious issue', async () => {
    const { container } = render(<MappingCanvas graph={graph} onChange={vi.fn()} />);
    const result = await axe.run(container, { rules: { 'color-contrast': { enabled: false } } });
    const serious = result.violations.filter(
      (v) => v.impact === 'serious' || v.impact === 'critical',
    );
    expect(serious.map((v) => `${v.id}: ${v.nodes.map((n) => n.target).join(', ')}`)).toEqual([]);
  });
});
