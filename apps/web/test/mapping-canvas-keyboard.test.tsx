// @vitest-environment happy-dom
// WP-836 the visual canvas from the keyboard (REQ-WEB-015, REQ-WEB-007): one node in the tab order,
// the arrow keys move in step order, Space chooses fields and M maps them, Delete and Alt+arrow
// remove and move steps, Enter opens a node, `?` lists the shortcuts, viewers change nothing, and
// axe finds no serious issue with the help dialog open.
import {
  isParseFailure,
  type MappingGraph,
  moveStep,
  printMapping,
  removeStep,
} from '@spur/mapping-graph';
import { parseMapping } from '@spur/mapping-graph/parse';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import axe from 'axe-core';
import { useState } from 'react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { MappingCanvas } from '../src/components/mappings/mapping-canvas';
import { graphToCanvas } from '../src/lib/mappings/canvas';
import { focusOrder, nodeName } from '../src/lib/mappings/canvas-a11y';
import { SECTION_10_SAMPLE } from './fixtures/section-10-sample';

// React Flow needs ResizeObserver and DOMMatrixReadOnly, which happy-dom lacks (as in
// mapping-canvas.test.tsx).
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
const order = focusOrder(canvas.nodes);

const wrappers = () => Array.from(document.querySelectorAll<HTMLElement>('.react-flow__node'));
const wrapper = (id: string) => {
  const el = document.querySelector<HTMLElement>(`.react-flow__node[data-id="${id}"]`);
  if (!el) throw new Error(`no node ${id}`);
  return el;
};
const idOf = (label: string) => {
  const n = canvas.nodes.find((x) => x.label === label);
  if (!n) throw new Error(`no node ${label}`);
  return n.id;
};
const press = (el: HTMLElement, key: string, init: { altKey?: boolean } = {}) =>
  act(() => {
    fireEvent.keyDown(el, { key, ...init });
  });
const status = () => screen.getByRole('status').textContent ?? '';

function Stateful({ onChange }: { onChange: (g: MappingGraph) => void }) {
  const [g, setG] = useState(graph);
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

describe('WP-836 deliverable 1 focus moves between nodes in step order', () => {
  it('WP-836 REQ-WEB-007 one node is in the tab order, named by kind, path and step', () => {
    render(<MappingCanvas graph={graph} onChange={vi.fn()} />);
    const tabbable = wrappers().filter((w) => w.getAttribute('tabindex') === '0');
    expect(tabbable.map((w) => w.dataset.id)).toEqual([order[0]]);
    for (const n of canvas.nodes) {
      expect(wrapper(n.id).getAttribute('aria-label')).toBe(nodeName(n));
      expect(wrapper(n.id).getAttribute('aria-describedby')).toBeTruthy();
    }
  });

  it('WP-836 REQ-WEB-007 the arrow keys, Home and End move focus in step order', () => {
    render(<MappingCanvas graph={graph} onChange={vi.fn()} />);
    const first = wrapper(order[0] as string);
    act(() => first.focus());
    press(first, 'ArrowDown');
    expect(document.activeElement).toBe(wrapper(order[1] as string));
    expect(wrapper(order[1] as string).getAttribute('tabindex')).toBe('0');
    expect(first.getAttribute('tabindex')).not.toBe('0');
    press(document.activeElement as HTMLElement, 'ArrowRight');
    expect(document.activeElement).toBe(wrapper(order[2] as string));
    press(document.activeElement as HTMLElement, 'ArrowUp');
    expect(document.activeElement).toBe(wrapper(order[1] as string));
    press(document.activeElement as HTMLElement, 'End');
    expect(document.activeElement).toBe(wrapper(order.at(-1) as string));
    press(document.activeElement as HTMLElement, 'Home');
    expect(document.activeElement).toBe(first);
  });

  it('WP-836 Enter opens a node: its step row in the step list', () => {
    render(<MappingCanvas graph={graph} onChange={vi.fn()} />);
    const bgm = wrapper(idOf('BGM · 1004'));
    act(() => bgm.focus());
    press(bgm, 'Enter');
    expect(document.activeElement?.tagName).toBe('LI');
    expect(document.activeElement?.textContent).toContain("2. const po = inn.require('BGM'");
  });
});

describe('WP-836 deliverable 1 map the chosen input field to the chosen output field', () => {
  it('WP-836 AC1 REQ-WEB-015 Space on a read and on an output field, then M, adds the mapping line', () => {
    const onChange = vi.fn();
    render(<Stateful onChange={onChange} />);
    const read = wrapper(idOf('BGM · 1004'));
    act(() => read.focus());
    press(read, ' ');
    expect(status()).toBe('Chose BGM · 1004 as the input field.');
    expect(read.querySelector('[data-chosen="input"]')).not.toBeNull();
    const target = wrapper(idOf('header · orderNumber'));
    press(target, ' ');
    expect(status()).toContain('Chose header · orderNumber as the output field.');
    press(target, 'm');
    // WP-922: header · orderNumber is mapped (to `po`), so M asks first; Replace maps it.
    expect(onChange).not.toHaveBeenCalled();
    act(() => {
      fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Replace' }));
    });
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(printMapping(onChange.mock.calls[0]?.[0])).toContain(
      "orderNumber: inn.value('BGM', '1004'),",
    );
    expect(status()).toBe('Replaced header · orderNumber in step 4 with BGM · 1004.');
    // The form shows the same choice, so the map command and the form are one action.
    const form = screen.getByRole('form', { name: 'Add a mapping line' });
    expect(within(form).getByLabelText<HTMLSelectElement>('Input field').value).toBe('BGM · 1004');
  });

  it('WP-836 Space on a node that is not a field, or M with nothing chosen, says why', () => {
    const onChange = vi.fn();
    render(<MappingCanvas graph={graph} onChange={onChange} />);
    const loop = wrapper(idOf('for each SG25'));
    press(loop, ' ');
    expect(status()).toBe('Only input field and output field nodes can be chosen.');
    press(loop, 'M');
    expect(status()).toBe('Not changed: Choose an input field and an output field.');
    expect(onChange).not.toHaveBeenCalled();
  });
});

describe('WP-836 deliverable 1 remove and move steps with shortcuts', () => {
  it('WP-836 REQ-WEB-015 Delete removes the focused node’s step; focus stays on the canvas', () => {
    const onChange = vi.fn();
    render(<Stateful onChange={onChange} />);
    const id = idOf('setBusinessRef');
    const at = canvas.nodes.find((n) => n.id === id)?.at ?? [];
    act(() => wrapper(id).focus());
    press(wrapper(id), 'Delete');
    expect(onChange.mock.calls[0]?.[0]).toEqual(removeStep(graph, at));
    expect(status()).toBe('Removed step 3.');
    expect(document.activeElement?.classList.contains('react-flow__node')).toBe(true);
  });

  it('WP-836 REQ-WEB-015 Alt+Down moves the step down and focus follows it; a refused move says why', () => {
    const onChange = vi.fn();
    render(<Stateful onChange={onChange} />);
    const id = idOf('setBusinessRef');
    act(() => wrapper(id).focus());
    press(wrapper(id), 'ArrowDown', { altKey: true });
    expect(onChange.mock.calls[0]?.[0]).toEqual(moveStep(graph, [2], 3));
    expect(status()).toBe('Moved step 3 down.');
    expect(document.activeElement?.getAttribute('aria-label')).toMatch(/^Step 4, action:/);
    // Nothing moves past the return.
    const ret = wrapper(order.at(-1) as string);
    press(ret, 'ArrowDown', { altKey: true });
    expect(status()).toMatch(/^Not changed: /);
    expect(onChange).toHaveBeenCalledTimes(1);
  });

  it('WP-836 Backspace on a step a later step needs is refused with the reason', () => {
    const onChange = vi.fn();
    render(<MappingCanvas graph={graph} onChange={onChange} />);
    press(wrapper(idOf('po')), 'Backspace');
    expect(status()).toBe('Not changed: A later step uses po.');
    expect(onChange).not.toHaveBeenCalled();
  });
});

describe('WP-836 deliverable 1 the help dialog lists the shortcuts', () => {
  it('WP-836 REQ-WEB-007 ? opens the dialog; it lists every shortcut and passes axe', async () => {
    render(<MappingCanvas graph={graph} onChange={vi.fn()} />);
    press(wrapper(order[0] as string), '?');
    const dialog = await screen.findByRole('dialog', { name: 'Canvas keyboard shortcuts' });
    const rows = within(dialog).getAllByRole('row');
    expect(rows.map((r) => r.textContent)).toContain(
      'MMap the selected input field to the selected output field',
    );
    // A header row and one per shortcut (WP-921 added T, "Move to"; WP-924b Shift+arrow keys).
    expect(rows).toHaveLength(14);
    // The dialog, as config-clone.test does: Radix hides the page behind it from happy-dom's axe.
    const result = await axe.run(dialog, {
      rules: { 'color-contrast': { enabled: false } },
    });
    const serious = result.violations.filter(
      (v) => v.impact === 'serious' || v.impact === 'critical',
    );
    expect(serious.map((v) => `${v.id}: ${v.nodes.map((n) => n.target).join(', ')}`)).toEqual([]);
  });

  it('WP-836 the "Keyboard shortcuts" button opens the same dialog', () => {
    render(<MappingCanvas graph={graph} />);
    fireEvent.click(screen.getByRole('button', { name: 'Keyboard shortcuts' }));
    const dialog = screen.getByRole('dialog', { name: 'Canvas keyboard shortcuts' });
    // Viewers see only the shortcuts that change nothing.
    expect(within(dialog).getAllByRole('row')).toHaveLength(7);
  });
});

describe('WP-836 REQ-WEB-004 viewers move around the canvas and change nothing', () => {
  it('WP-836 REQ-WEB-004 Space, M, Delete and Alt+arrow change nothing on a read-only canvas', () => {
    render(<MappingCanvas graph={graph} />);
    const bgm = wrapper(idOf('BGM · 1004'));
    act(() => bgm.focus());
    press(bgm, ' ');
    expect(status()).toBe('The canvas is read-only.');
    press(bgm, 'm');
    press(bgm, 'Delete');
    press(bgm, 'ArrowUp', { altKey: true });
    expect(status()).toBe('The canvas is read-only.');
    press(bgm, 'ArrowDown');
    expect(document.activeElement).not.toBe(bgm);
  });
});
