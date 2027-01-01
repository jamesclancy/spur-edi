// @vitest-environment happy-dom
// WP-923 the function palette (REQ-WEB-023, REQ-WEB-007, WCAG 2.5.7): a palette beside the canvas
// lists every function; dragging one onto an edge's drop zone or an output field opens a form, and
// nothing changes until Insert; ctx.counters.next is refused on an edge and goes through WP-922's
// dialog on a mapped field; "Insert…" starts place mode, where a click or Enter on an output field
// chooses it; every step is announced; viewers see no palette; axe passes with the palette, place
// mode and the form open.
import { isParseFailure, type MappingGraph, printMapping } from '@spur/mapping-graph';
import { parseMapping } from '@spur/mapping-graph/parse';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import axe from 'axe-core';
import { useState } from 'react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { MappingCanvas } from '../src/components/mappings/mapping-canvas';
import { graphToCanvas } from '../src/lib/mappings/canvas';
import type { CodeListOption } from '../src/lib/mappings/canvas-forms';
import { SECTION_10_SAMPLE } from './fixtures/section-10-sample';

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
const PRINTED = printMapping(graph);
const canvas = graphToCanvas(graph);
const CODE_LISTS: CodeListOption[] = [{ code: 'units', name: 'Units', columns: ['edi'] }];

const status = () => screen.getByRole('status', { hidden: true }).textContent ?? '';
const card = (label: string) => {
  const found = screen.getAllByTestId('canvas-node').find((c) => c.dataset.label === label);
  if (!found) throw new Error(`no node ${label}`);
  return found;
};
const wrapperOf = (label: string) => card(label).closest<HTMLElement>('.react-flow__node');
const edgeId = (into: string, from: string) => {
  const name = (id: string) => canvas.nodes.find((n) => n.id === id)?.label;
  const e = canvas.edges.find((x) => name(x.target) === into && name(x.source) === from);
  if (!e) throw new Error(`no edge ${from} -> ${into}`);
  return e.id;
};
const zone = (id: string) => {
  const el = document.querySelector<HTMLElement>(`[data-palette-target="edge:${id}"]`);
  if (!el) throw new Error(`no drop zone for ${id}`);
  return el;
};
const handle = (label: string) =>
  screen.getByRole('button', { name: `Drag ${label}`, hidden: true });
const insertButton = (label: string) => screen.getByRole('button', { name: `Insert… ${label}` });
const pointer = { pointerId: 1, button: 0, isPrimary: true };
/** Picks up a palette function and moves it far enough to start a drag. */
function pickUp(label: string) {
  act(() => {
    fireEvent.pointerDown(handle(label), { ...pointer, clientX: 0, clientY: 0 });
  });
  act(() => {
    fireEvent.pointerMove(document.body, { ...pointer, clientX: 40, clientY: 40 });
  });
}
const moveOver = (el: HTMLElement) =>
  act(() => {
    fireEvent.pointerMove(el, { ...pointer, clientX: 60, clientY: 60 });
  });
const release = (el: HTMLElement) =>
  act(() => {
    fireEvent.pointerUp(el, { ...pointer, clientX: 60, clientY: 60 });
  });
const form = (label: string) => screen.getByRole('dialog', { name: `Insert ${label}` });

function Stateful({
  onChange,
  start = graph,
}: {
  onChange: (g: MappingGraph) => void;
  start?: MappingGraph;
}) {
  const [g, setG] = useState(start);
  return (
    <MappingCanvas
      graph={g}
      codeLists={CODE_LISTS}
      onChange={(next) => {
        onChange(next);
        setG(next);
      }}
    />
  );
}

describe('WP-923 deliverable 3 the palette', () => {
  it('WP-923 AC1 REQ-WEB-023 one entry per function kind in three groups, each with Insert… in the tab order', () => {
    render(<MappingCanvas graph={graph} onChange={vi.fn()} codeLists={CODE_LISTS} />);
    const palette = screen.getByRole('complementary', { name: 'Functions' });
    expect(
      within(palette)
        .getAllByRole('heading', { level: 4 })
        .map((h) => h.textContent),
    ).toEqual(['Format', 'Code lists', 'Counters and state']);
    expect(screen.getAllByTestId('palette-entry').map((e) => e.dataset.kind)).toEqual([
      'fmt.date',
      'fmt.decimal',
      'fmt.pad',
      'codes.lookup',
      'codes.reverse',
      'codes.require',
      'counters.next',
      'state.get',
    ]);
    const inserts = within(palette).getAllByRole('button', { name: /^Insert… / });
    expect(inserts).toHaveLength(8);
    for (const b of inserts) expect(b.tabIndex).toBe(0);
  });

  it('WP-923 AC7 REQ-WEB-004 a viewer sees no palette', () => {
    render(<MappingCanvas graph={graph} />);
    expect(screen.queryByRole('complementary', { name: 'Functions' })).toBeNull();
    expect(screen.queryAllByTestId('palette-entry')).toHaveLength(0);
  });
});

describe('WP-923 AC1 AC2 dragging a function onto an edge or an output field', () => {
  it('WP-923 AC1 AC2 REQ-WEB-023 Format a date onto the edge into fmt.date wraps that input after the form, announced', async () => {
    const onChange = vi.fn();
    const user = userEvent.setup();
    render(<Stateful onChange={onChange} />);
    expect(document.querySelectorAll('[data-palette-target]')).toHaveLength(0);
    pickUp('Format a date');
    expect(status()).toBe(
      'Picked up Format a date. Drop it on an edge or an output field; Escape puts it back.',
    );
    // Drop zones show while a function is dragged; output fields are allowed, other nodes dim.
    expect(document.querySelectorAll('[data-palette-target]').length).toBeGreaterThan(0);
    expect(card('header · orderNumber').dataset.drop).toBe('allowed');
    expect(card('po').dataset.drop).toBe('dim');
    const target = zone(edgeId('fmt.date', 'DTM[C507.2005=137] · C507.2380'));
    moveOver(target);
    expect(status()).toBe(
      'Format a date over the edge from DTM[C507.2005=137] · C507.2380 to fmt.date in step 4.',
    );
    release(target);
    const dialog = form('Format a date');
    expect(status()).toBe('Set up Format a date for step 4: header · orderDate, then Insert.');
    expect(onChange).not.toHaveBeenCalled();
    expect(within(dialog).getByText("inn.value('DTM[C507.2005=137]', 'C507.2380')")).toBeTruthy();
    await user.selectOptions(within(dialog).getByLabelText('To format'), 'YYMMDD');
    expect(within(dialog).getByTestId('palette-line').textContent).toBe(
      "orderDate: ctx.fmt.date(ctx.fmt.date(inn.value('DTM[C507.2005=137]', 'C507.2380'), 'CCYYMMDD', 'YYMMDD'), 'CCYYMMDD', 'ISO'),",
    );
    await user.click(within(dialog).getByRole('button', { name: 'Insert' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(status()).toBe('Inserted Format a date into step 4: header · orderDate.');
    const printed = printMapping(onChange.mock.calls[0]?.[0]);
    expect(printed).toContain(
      "ctx.fmt.date(ctx.fmt.date(inn.value('DTM[C507.2005=137]', 'C507.2380'), 'CCYYMMDD', 'YYMMDD'), 'CCYYMMDD', 'ISO')",
    );
  });

  it('WP-923 AC1 Look up a code onto an output field wraps the whole value; Cancel changes nothing', async () => {
    const onChange = vi.fn();
    const user = userEvent.setup();
    render(<Stateful onChange={onChange} />);
    pickUp('Look up a code');
    moveOver(card('lines/line · quantity'));
    expect(card('lines/line · quantity').dataset.drop).toBe('over');
    release(card('lines/line · quantity'));
    let dialog = form('Look up a code');
    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(status()).toBe('Not inserted. Nothing changed.');
    expect(onChange).not.toHaveBeenCalled();
    pickUp('Look up a code');
    release(card('lines/line · quantity'));
    dialog = form('Look up a code');
    await user.selectOptions(within(dialog).getByLabelText('Code list'), 'units');
    await user.selectOptions(within(dialog).getByLabelText('Column (optional)'), 'edi');
    await user.click(within(dialog).getByRole('button', { name: 'Insert' }));
    expect(printMapping(onChange.mock.calls[0]?.[0])).toContain(
      "quantity: ctx.codes.lookup('units', qty.get('C186.6060') ?? '', 'edi'),",
    );
  });

  it('WP-923 AC4 REQ-WEB-023 Next counter number on an edge is refused with the reason; on a mapped field it opens the replace-or-combine dialog', async () => {
    const onChange = vi.fn();
    const user = userEvent.setup();
    render(<Stateful onChange={onChange} />);
    pickUp('Next counter number');
    const target = zone(edgeId('fmt.date', 'DTM[C507.2005=137] · C507.2380'));
    expect(target.dataset.drop).toBe('refused');
    moveOver(target);
    expect(status()).toContain(
      'Next counter number cannot go on the edge from DTM[C507.2005=137] · C507.2380 to fmt.date in step 4: Next counter number takes no input: drop it on an output field.',
    );
    release(target);
    expect(status()).toMatch(/^Not inserted: Next counter number cannot go on/);
    expect(screen.queryByRole('dialog')).toBeNull();
    pickUp('Next counter number');
    release(card('header · orderNumber'));
    const dialog = form('Next counter number');
    expect(
      within(dialog).getByText('Order-bound (counter): it runs in step 4, in step order.'),
    ).toBeTruthy();
    await user.type(within(dialog).getByLabelText('Counter key'), 'orders');
    expect(
      within(dialog).getByText('Order-bound (counter orders): it runs in step 4, in step order.'),
    ).toBeTruthy();
    await user.click(within(dialog).getByRole('button', { name: 'Insert' }));
    const ask = screen.getByRole('dialog', { name: 'header · orderNumber is already mapped' });
    expect(onChange).not.toHaveBeenCalled();
    await user.click(within(ask).getByRole('button', { name: 'Replace' }));
    expect(printMapping(onChange.mock.calls[0]?.[0])).toContain(
      "orderNumber: ctx.counters.next('orders'),",
    );
  });

  it('WP-923 AC6 a drop on nothing and Escape are announced and change nothing', () => {
    const onChange = vi.fn();
    render(<Stateful onChange={onChange} />);
    pickUp('Pad text');
    release(document.body);
    expect(status()).toBe(
      'Pad text was not dropped on an edge or an output field. Nothing changed.',
    );
    pickUp('Pad text');
    act(() => {
      fireEvent.keyDown(window, { key: 'Escape' });
    });
    expect(status()).toBe('Put Pad text back. Nothing changed.');
    expect(document.querySelectorAll('[data-palette-target]')).toHaveLength(0);
    expect(onChange).not.toHaveBeenCalled();
  });
});

describe('WP-923 AC6 single pointer and keyboard: place mode', () => {
  it('WP-923 AC6 REQ-WEB-007 WCAG 2.5.7 keyboard only: Insert…, Enter on a focused output field, choose the input, Insert', async () => {
    const onChange = vi.fn();
    const user = userEvent.setup();
    render(<Stateful onChange={onChange} />);
    insertButton('Round a decimal').focus();
    await user.keyboard('{Enter}');
    expect(status()).toBe(
      'Place mode for Round a decimal: click or tap an output field, or focus one on the canvas and press Enter. Escape leaves place mode.',
    );
    // Focus moves to the first output field that takes it.
    expect(document.activeElement).toBe(wrapperOf('header · orderNumber'));
    expect(card('po').dataset.drop).toBe('dim');
    // Enter on a node that is not an output field says why and stays in place mode.
    const po = wrapperOf('po') as HTMLElement;
    po.focus();
    fireEvent.keyDown(po, { key: 'Enter' });
    expect(status()).toBe(
      'Round a decimal cannot go on po in step 2: only an output field or an edge takes a function.',
    );
    const date = wrapperOf('header · orderDate') as HTMLElement;
    date.focus();
    fireEvent.keyDown(date, { key: 'Enter' });
    const dialog = form('Round a decimal');
    await user.selectOptions(
      within(dialog).getByLabelText('Wrap'),
      'The input DTM[C507.2005=137] · C507.2380 into fmt.date',
    );
    await user.type(within(dialog).getByLabelText('Places'), '2');
    await user.keyboard('{Enter}');
    expect(status()).toBe('Inserted Round a decimal into step 4: header · orderDate.');
    expect(printMapping(onChange.mock.calls[0]?.[0])).toContain(
      "ctx.fmt.date(ctx.fmt.decimal(inn.value('DTM[C507.2005=137]', 'C507.2380'), 2), 'CCYYMMDD', 'ISO')",
    );
  });

  it('WP-923 AC6 single pointer: a click on Insert… and a click on an output field; Escape leaves place mode', async () => {
    const onChange = vi.fn();
    const user = userEvent.setup();
    render(<Stateful onChange={onChange} />);
    await user.click(insertButton('Read saved state'));
    expect(card('header · orderNumber').dataset.drop).toBe('allowed');
    expect(screen.getByText(/^Placing Read saved state: /)).toBeTruthy();
    await user.keyboard('{Escape}');
    expect(status()).toBe('Left place mode for Read saved state. Nothing changed.');
    // Place mode really ended: no target is marked, the placing line is gone, and a click on an
    // output field opens no form.
    for (const c of screen.getAllByTestId('canvas-node')) expect(c.dataset.drop).toBeUndefined();
    expect(screen.queryByText(/^Placing /)).toBeNull();
    fireEvent.click(wrapperOf('header · orderNumber') as HTMLElement);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(onChange).not.toHaveBeenCalled();
    await user.click(insertButton('Read saved state'));
    fireEvent.click(wrapperOf('header · orderNumber') as HTMLElement);
    const dialog = form('Read saved state');
    await user.type(within(dialog).getByLabelText('State namespace'), 'seen');
    await user.click(within(dialog).getByRole('button', { name: 'Insert' }));
    expect(printMapping(onChange.mock.calls[0]?.[0])).toContain(
      "orderNumber: ctx.state.get('seen', po),",
    );
  });

  it('WP-923 AC6 a click on a palette entry starts place mode too', async () => {
    const user = userEvent.setup();
    render(<Stateful onChange={vi.fn()} />);
    await user.click(handle('Pad text'));
    expect(status()).toContain('Place mode for Pad text');
  });

  it('WP-923 every kind can be inserted with place mode and the keyboard', async () => {
    const values: Record<string, Array<[string, string]>> = {
      'Format a date': [],
      'Round a decimal': [['Places', '1']],
      'Pad text': [['Length', '4']],
      'Look up a code': [],
      'Look up a code in reverse': [],
      'Look up a code that must exist': [],
      'Next counter number': [['Counter key', 'k']],
      'Read saved state': [['State namespace', 'ns']],
    };
    for (const [label, typed] of Object.entries(values)) {
      cleanup();
      const onChange = vi.fn();
      const user = userEvent.setup();
      render(<Stateful onChange={onChange} />);
      insertButton(label).focus();
      await user.keyboard('{Enter}');
      const qty = wrapperOf('lines/line · quantity') as HTMLElement;
      qty.focus();
      fireEvent.keyDown(qty, { key: 'Enter' });
      const dialog = form(label);
      if (label.startsWith('Look up')) {
        await user.selectOptions(within(dialog).getByLabelText('Code list'), 'units');
      }
      for (const [name, text] of typed) await user.type(within(dialog).getByLabelText(name), text);
      await user.click(within(dialog).getByRole('button', { name: 'Insert' }));
      if (label === 'Next counter number') {
        const ask = screen.getByRole('dialog', { name: 'lines/line · quantity is already mapped' });
        await user.click(within(ask).getByRole('button', { name: 'Replace' }));
      }
      expect(onChange, label).toHaveBeenCalledTimes(1);
      expect(printMapping(onChange.mock.calls[0]?.[0])).not.toBe(PRINTED);
    }
  });
});

describe('WP-923 deliverable 3 refused targets are dimmed and say why', () => {
  const counted = graphOf(`import { defineMapping } from '@spur/mapping-sdk';

export default defineMapping({
  from: { editype: 'edifact', messageType: 'ORDERS_D96A' },
  to: { editype: 'json', messageType: 'acme_order_v1' },
  map(inn, ctx) {
    const out = ctx.newDoc();
    out.set('header', { lines: inn.count('SG25'), orderNumber: inn.value('BGM', '1004') });
    return out;
  },
});
`);
  const WHY = 'ctx.fmt.date takes text, and that value is a number';

  it('WP-923 a number field is refused while a function is dragged, and says why when pointed at', () => {
    render(<Stateful onChange={vi.fn()} start={counted} />);
    pickUp('Format a date');
    expect(card('header · lines').dataset.drop).toBe('refused');
    expect(card('header · orderNumber').dataset.drop).toBe('allowed');
    moveOver(card('header · lines'));
    expect(card('header · lines').dataset.drop).toBe('refused');
    expect(card('header · lines').textContent).toContain(`Cannot take it: ${WHY}`);
    expect(status()).toBe(`Format a date cannot go on header · lines in step 2: ${WHY}.`);
    release(card('header · lines'));
    expect(status()).toBe(
      `Not inserted: Format a date cannot go on header · lines in step 2: ${WHY}.`,
    );
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('WP-923 in place mode a refused field is dimmed with its reason, and choosing it opens no form', async () => {
    const user = userEvent.setup();
    render(<Stateful onChange={vi.fn()} start={counted} />);
    await user.click(insertButton('Format a date'));
    expect(card('header · lines').dataset.drop).toBe('refused');
    expect(card('header · lines').textContent).toContain(`Cannot take it: ${WHY}`);
    expect(card('header · orderNumber').dataset.drop).toBe('allowed');
    fireEvent.click(wrapperOf('header · lines') as HTMLElement);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(status()).toBe(`Format a date cannot go on header · lines in step 2: ${WHY}.`);
  });
});

describe('WP-923 AC7 accessibility', () => {
  const serious = async (el: Element) => {
    const result = await axe.run(el, { rules: { 'color-contrast': { enabled: false } } });
    return result.violations
      .filter((v) => v.impact === 'serious' || v.impact === 'critical')
      .map((v) => `${v.id}: ${v.nodes.map((n) => n.target).join(', ')}`);
  };

  it('WP-923 AC7 REQ-WEB-007 axe finds no serious issue with the palette, place mode and the form open', async () => {
    const user = userEvent.setup();
    render(<Stateful onChange={vi.fn()} />);
    expect(await serious(document.body)).toEqual([]);
    await user.click(insertButton('Format a date'));
    expect(await serious(document.body)).toEqual([]);
    fireEvent.click(wrapperOf('header · orderNumber') as HTMLElement);
    expect(await serious(form('Format a date'))).toEqual([]);
  });
});
