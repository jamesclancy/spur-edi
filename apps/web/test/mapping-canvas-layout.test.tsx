// @vitest-environment happy-dom
// WP-924b movable nodes on the canvas (REQ-WEB-025, REQ-WEB-007, REQ-WEB-004): stored positions
// place the nodes, a drag's drop is one edit through the canvas's onChange, the "Move node"
// buttons and Shift+arrows nudge the focused node (WCAG 2.5.7), Reset layout asks first, a block
// that cannot be used shows the warning and the computed layout, each move, reset and warning is
// announced once, and viewers see the stored layout with no way to move a node.
import {
  isEditFailure,
  isParseFailure,
  type MappingGraph,
  printMapping,
  setPositions,
} from '@spur/mapping-graph';
import { parseMapping } from '@spur/mapping-graph/parse';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import axe from 'axe-core';
import { useState } from 'react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { MappingCanvas } from '../src/components/mappings/mapping-canvas';
import { graphToCanvas } from '../src/lib/mappings/canvas';
import { GRID } from '../src/lib/mappings/canvas-layout';
import { SECTION_10_SAMPLE } from './fixtures/section-10-sample';

// React Flow needs ResizeObserver and DOMMatrixReadOnly, which happy-dom lacks.
beforeAll(() => {
  class Observer {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  vi.stubGlobal('ResizeObserver', Observer);
  class Matrix {
    m22 = 1;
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
const canvas = graphToCanvas(graph);
const nodeOf = (label: string) => {
  const n = canvas.nodes.find((x) => x.label === label);
  if (!n) throw new Error(`no node ${label}`);
  return n;
};
const wrapper = (id: string) => {
  const el = document.querySelector<HTMLElement>(`.react-flow__node[data-id="${id}"]`);
  if (!el) throw new Error(`no node ${id}`);
  return el;
};
/** Where React Flow draws a node: its wrapper's translate. */
const drawnAt = (id: string) => {
  const m = /translate\((-?[\d.]+)px,\s*(-?[\d.]+)px\)/.exec(wrapper(id).style.transform);
  return m ? { x: Number(m[1]), y: Number(m[2]) } : null;
};
const press = (el: HTMLElement, key: string, init: { shiftKey?: boolean } = {}) =>
  act(() => {
    fireEvent.keyDown(el, { key, ...init });
  });
const status = () => screen.getByRole('status').textContent ?? '';
const DATE = 'header · orderDate';
const DATE_NAME = 'Step 4, output field: header · orderDate';

function Stateful({
  start = graph,
  onChange,
}: {
  start?: MappingGraph;
  onChange: (g: MappingGraph) => void;
}) {
  const [g, setG] = useState(start);
  return (
    <MappingCanvas
      graph={g}
      onChange={(next) => {
        onChange(next);
        setG(next);
      }}
    />
  );
}

const withPosition = (label: string, at: { x: number; y: number }): MappingGraph => {
  const keys = canvas.nodes.map((n) => n.key);
  const g = setPositions(graph, { [nodeOf(label).key]: at }, keys);
  if (isEditFailure(g)) throw new Error(g.reason);
  // Through the text, as the studio has it: the block is parsed back.
  return graphOf(printMapping(g, { original: SECTION_10_SAMPLE }));
};
const BROKEN = printMapping(withPosition(DATE, { x: 800, y: 800 }), {
  original: SECTION_10_SAMPLE,
}).replace(/"sum":"[0-9a-f]{8}"/, '"sum":"00000000"');

describe('WP-924b deliverable 1 stored positions on the canvas', () => {
  it('WP-924b AC3 a node with a stored position is drawn there; the others where they were', () => {
    render(<MappingCanvas graph={withPosition(DATE, { x: 960, y: 16 })} onChange={vi.fn()} />);
    expect(drawnAt(nodeOf(DATE).id)).toEqual({ x: 960, y: 16 });
    const other = nodeOf('header · orderNumber');
    expect(drawnAt(other.id)).toEqual(other.position);
  });
});

describe('WP-924b deliverable 2 dragging a node', () => {
  it('WP-924b AC1 editors can drag nodes; the step grip is not the drag control', () => {
    render(<MappingCanvas graph={graph} onChange={vi.fn()} />);
    const el = wrapper(nodeOf(DATE).id);
    expect(el.classList.contains('draggable')).toBe(true);
    const grip = within(el).getByRole('button', { name: 'Move step 4' });
    expect(grip.classList.contains('nodrag')).toBe(true);
  });

  it('WP-924b AC1 REQ-WEB-025 a drag is one edit when it stops, snapped to the grid, and is announced', async () => {
    const onChange = vi.fn();
    render(<Stateful onChange={onChange} />);
    const date = nodeOf(DATE);
    const el = wrapper(date.id);
    // React Flow's drag (d3-drag) follows mouse events on the node and the window.
    await act(async () => {
      fireEvent.mouseDown(el, { clientX: 10, clientY: 10, button: 0, view: window });
      for (let i = 1; i <= 10; i++) {
        fireEvent.mouseMove(window, { clientX: 10 + i * 10, clientY: 10 + i * 5, view: window });
      }
      fireEvent.mouseUp(window, { clientX: 110, clientY: 60, view: window });
    });
    expect(onChange).toHaveBeenCalledTimes(1);
    const moved = onChange.mock.calls[0]?.[0] as MappingGraph;
    const at = moved.positions?.[date.key];
    expect(at).toBeDefined();
    expect((at?.x ?? 1) % GRID).toBe(0);
    expect((at?.y ?? 1) % GRID).toBe(0);
    expect(at).not.toEqual(date.position);
    expect(status()).toBe(`Moved node ${DATE_NAME}`);
    // d3-drag swallows the click that ends a drag until its next tick; let it pass.
    await act(() => new Promise((r) => setTimeout(r, 20)));
  });
});

describe('WP-924b the "Move to" menu and a node drag', () => {
  it('WP-924b a node drag closes an open "Move to" menu (WP-921 review follow-up)', async () => {
    render(<Stateful onChange={vi.fn()} />);
    const header = wrapper(nodeOf('header · orderNumber').id);
    act(() => header.focus());
    press(header, 't');
    expect(screen.getByRole('menu')).toBeTruthy();
    const other = wrapper(nodeOf('for each SG25').id);
    await act(async () => {
      fireEvent.mouseDown(other, { clientX: 10, clientY: 10, button: 0, view: window });
      for (let i = 1; i <= 6; i++) {
        fireEvent.mouseMove(window, { clientX: 10 + i * 10, clientY: 10, view: window });
      }
      fireEvent.mouseUp(window, { clientX: 70, clientY: 10, view: window });
    });
    expect(screen.queryByRole('menu')).toBeNull();
    // d3-drag swallows the click that ends a drag until its next tick; let it pass.
    await act(() => new Promise((r) => setTimeout(r, 20)));
  });
});

describe('WP-924b deliverable 3 the "Move node" buttons and Shift+arrows', () => {
  it('WP-924b AC5 WCAG 2.5.7 the focused node has four "Move node" buttons that move it one grid step', () => {
    const onChange = vi.fn();
    render(<Stateful onChange={onChange} />);
    const date = nodeOf(DATE);
    act(() => wrapper(date.id).focus());
    const group = screen.getByRole('group', { name: 'Move node' });
    expect(group.closest('.react-flow__node-toolbar')?.getAttribute('data-id')).toBe(date.id);
    const buttons = within(group).getAllByRole('button');
    expect(buttons.map((b) => b.getAttribute('aria-label'))).toEqual([
      'Move node left',
      'Move node up',
      'Move node down',
      'Move node right',
    ]);
    // Only the focused node has them.
    expect(screen.getAllByRole('group', { name: 'Move node' })).toHaveLength(1);
    act(() => {
      fireEvent.click(within(group).getByRole('button', { name: 'Move node right' }));
    });
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange.mock.calls[0]?.[0].positions).toEqual({
      [date.key]: { x: date.position.x + GRID, y: date.position.y },
    });
    expect(status()).toBe(`Moved node ${DATE_NAME}`);
    expect(drawnAt(date.id)).toEqual({ x: date.position.x + GRID, y: date.position.y });
    act(() => {
      fireEvent.click(screen.getByRole('button', { name: 'Move node down' }));
    });
    expect(onChange.mock.calls[1]?.[0].positions).toEqual({
      [date.key]: { x: date.position.x + GRID, y: date.position.y + GRID },
    });
  });

  it('WP-924b AC5 a click on a node gives it the "Move node" buttons (single pointer)', () => {
    render(<MappingCanvas graph={graph} onChange={vi.fn()} />);
    const date = nodeOf(DATE);
    act(() => {
      fireEvent.click(wrapper(date.id));
    });
    const group = screen.getByRole('group', { name: 'Move node' });
    expect(group.closest('.react-flow__node-toolbar')?.getAttribute('data-id')).toBe(date.id);
  });

  it('WP-924b AC5 every node can be moved with Shift+arrows; focus stays on it', () => {
    const onChange = vi.fn();
    render(<Stateful onChange={onChange} />);
    for (const [i, n] of canvas.nodes.entries()) {
      act(() => wrapper(n.id).focus());
      press(wrapper(n.id), 'ArrowLeft', { shiftKey: true });
      const moved = onChange.mock.calls[i]?.[0] as MappingGraph;
      expect(moved.positions?.[n.key], n.label).toEqual({
        x: n.position.x - GRID,
        y: n.position.y,
      });
      expect(document.activeElement).toBe(wrapper(n.id));
    }
    expect(onChange).toHaveBeenCalledTimes(canvas.nodes.length);
  });

  it('WP-924b AC5 each nudge is announced once', () => {
    render(<Stateful onChange={vi.fn()} />);
    const date = nodeOf(DATE);
    act(() => wrapper(date.id).focus());
    press(wrapper(date.id), 'ArrowUp', { shiftKey: true });
    expect(status()).toBe(`Moved node ${DATE_NAME}`);
    expect(screen.getAllByText(`Moved node ${DATE_NAME}`)).toHaveLength(1);
  });

  it('WP-924b AC5 the help dialog lists Shift+arrow keys', () => {
    render(<MappingCanvas graph={graph} onChange={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Keyboard shortcuts' }));
    const dialog = screen.getByRole('dialog', { name: 'Canvas keyboard shortcuts' });
    expect(within(dialog).getByText('Shift+arrow keys')).toBeTruthy();
  });

  it('WP-924b AC1 Reset layout asks first; Reset removes the positions and is announced', () => {
    const onChange = vi.fn();
    render(<Stateful start={withPosition(DATE, { x: 0, y: 0 })} onChange={onChange} />);
    fireEvent.click(screen.getByRole('button', { name: 'Reset layout' }));
    const ask = screen.getByRole('dialog', { name: 'Reset the layout?' });
    fireEvent.click(within(ask).getByRole('button', { name: 'Cancel' }));
    expect(onChange).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Reset layout' }));
    fireEvent.click(
      within(screen.getByRole('dialog', { name: 'Reset the layout?' })).getByRole('button', {
        name: 'Reset',
      }),
    );
    expect(onChange).toHaveBeenCalledTimes(1);
    const reset = onChange.mock.calls[0]?.[0] as MappingGraph;
    expect(reset.positions).toEqual({});
    expect(status()).toBe('Layout reset');
    expect(drawnAt(nodeOf(DATE).id)).toEqual(nodeOf(DATE).position);
  });

  it('WP-924b Reset layout is disabled when there is no layout to reset', () => {
    render(<MappingCanvas graph={graph} onChange={vi.fn()} />);
    expect(screen.getByRole('button', { name: 'Reset layout' })).toHaveProperty('disabled', true);
  });
});

describe('WP-924b deliverable 4 a block that cannot be used', () => {
  it('WP-924b AC4 the warning shows above the canvas with the computed layout, announced once', () => {
    const g = graphOf(BROKEN);
    expect(g.layoutWarning).toBeDefined();
    const { rerender } = render(<MappingCanvas graph={g} onChange={vi.fn()} />);
    const note = screen.getByRole('note', { name: 'Saved layout ignored' });
    expect(note.textContent).toContain(
      'The saved layout is ignored: the saved layout was changed by hand',
    );
    expect(note.textContent).toContain('The next node move or Reset layout rewrites it.');
    expect(drawnAt(nodeOf(DATE).id)).toEqual(nodeOf(DATE).position);
    expect(status()).toBe(note.querySelector('p')?.textContent);
    // A new graph with the same warning (another edit) does not announce it again.
    press(wrapper(nodeOf('for each SG25').id), ' ');
    const other = 'Only input field and output field nodes can be chosen.';
    expect(status()).toBe(other);
    rerender(<MappingCanvas graph={graphOf(BROKEN)} onChange={vi.fn()} />);
    expect(status()).toBe(other);
    expect(screen.getByRole('button', { name: 'Reset layout' })).toHaveProperty('disabled', false);
  });

  it('WP-924b AC4 a node move replaces the broken block, and the warning goes', () => {
    const onChange = vi.fn();
    render(<Stateful start={graphOf(BROKEN)} onChange={onChange} />);
    const date = nodeOf(DATE);
    act(() => wrapper(date.id).focus());
    press(wrapper(date.id), 'ArrowRight', { shiftKey: true });
    const text = printMapping(onChange.mock.calls[0]?.[0], { original: BROKEN });
    const again = graphOf(text);
    expect(again.layoutWarning).toBeUndefined();
    expect(again.positions).toEqual({
      [date.key]: { x: date.position.x + GRID, y: date.position.y },
    });
    expect(text.match(/spur-layout/g)).toHaveLength(1);
  });

  it('WP-924b Q-1212 a second layout comment: the warning says to remove it by hand', () => {
    const doubled = BROKEN.replace(
      'map(inn, ctx) {',
      'map(inn, ctx) {\n    /* spur-layout v1 {} */',
    );
    render(<MappingCanvas graph={graphOf(doubled)} onChange={vi.fn()} />);
    expect(screen.getByRole('note', { name: 'Saved layout ignored' }).textContent).toContain(
      'Remove the extra spur-layout comment in the Code tab',
    );
  });

  it('WP-924b AC7 axe finds no serious issue with the warning and the "Move node" control shown', async () => {
    render(<MappingCanvas graph={graphOf(BROKEN)} onChange={vi.fn()} />);
    act(() => wrapper(nodeOf(DATE).id).focus());
    const result = await axe.run(screen.getByRole('region', { name: 'Mapping canvas' }), {
      rules: { 'color-contrast': { enabled: false } },
    });
    const serious = result.violations.filter(
      (v) => v.impact === 'serious' || v.impact === 'critical',
    );
    expect(serious.map((v) => `${v.id}: ${v.nodes.map((n) => n.target).join(', ')}`)).toEqual([]);
  });
});

describe('WP-924b deliverable 6 viewers (REQ-WEB-004)', () => {
  it('WP-924b AC6 REQ-WEB-004 a viewer sees the stored layout and gets no drag, nudge or Reset', () => {
    render(<MappingCanvas graph={withPosition(DATE, { x: 960, y: 16 })} />);
    const date = nodeOf(DATE);
    expect(drawnAt(date.id)).toEqual({ x: 960, y: 16 });
    expect(wrapper(date.id).classList.contains('draggable')).toBe(false);
    act(() => wrapper(date.id).focus());
    expect(screen.queryByRole('group', { name: 'Move node' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Reset layout' })).toBeNull();
    press(wrapper(date.id), 'ArrowRight', { shiftKey: true });
    expect(status()).toBe('The canvas is read-only.');
    expect(drawnAt(date.id)).toEqual({ x: 960, y: 16 });
  });
});
