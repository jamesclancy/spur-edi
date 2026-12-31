// @vitest-environment happy-dom
// WP-834 the canvas's function, guard, action and code nodes (REQ-WEB-015): code nodes are grey,
// read-only and open the Code tab at their line (AC3), a counter call added before an existing one
// shows both step numbers in printed order (AC4, REQ-SCR-007), the "Add a step" form works from
// the keyboard, and the canvas with code nodes and forms passes axe (REQ-WEB-007).
import { isParseFailure, type MappingGraph, MOVES_OFF, printMapping } from '@spur/mapping-graph';
import { parseMapping } from '@spur/mapping-graph/parse';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import axe from 'axe-core';
import { useState } from 'react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { MappingCanvas } from '../src/components/mappings/mapping-canvas';
import { HANDLE_MIME } from '../src/lib/mappings/handles';
import { sampleMapping } from './fixtures/section-10-sample';

// React Flow needs ResizeObserver and DOMMatrixReadOnly, which happy-dom lacks (as in WP-833's test).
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
const x12 = graphOf(sampleMapping('x12-demo-to-xml'));
const csv = graphOf(sampleMapping('csv-orders-to-edifact'));
const edifact = graphOf(sampleMapping('edifact-orders-to-json'));
const cards = (kind?: string) =>
  screen.getAllByTestId('canvas-node').filter((c) => kind === undefined || c.dataset.kind === kind);
const lastGraph = (fn: ReturnType<typeof vi.fn>): MappingGraph => fn.mock.calls.at(-1)?.[0];

function Stateful({ graph, spy }: { graph: MappingGraph; spy?: (g: MappingGraph) => void }) {
  const [g, setG] = useState(graph);
  return (
    <MappingCanvas
      graph={g}
      onChange={(next) => {
        spy?.(next);
        setG(next);
      }}
      codeLists={[{ code: 'units', name: 'Units', columns: ['x12'] }]}
    />
  );
}

describe('WP-834 AC3 code nodes are grey, read-only and open the Code tab at their line', () => {
  it('WP-834 AC3 REQ-WEB-015 a code node takes no edit and "Edit in code" gives its line', async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    const onEditInCode = vi.fn();
    render(<MappingCanvas graph={x12} onChange={onChange} onEditInCode={onEditInCode} />);
    const codes = cards('code');
    expect(codes).toHaveLength(2);
    const [state] = codes as [HTMLElement];
    expect(state.className).toContain('bg-muted');
    expect(state.closest('.react-flow__node')?.getAttribute('aria-label')).toMatch(
      /^Step 4, code, read-only: ctx\.state\.get<string>/,
    );
    expect(state.textContent).toContain("ctx.state.get<string>('demo-orders', sender)");
    // No connectable handle, and a dropped field changes nothing.
    expect(state.querySelectorAll('.react-flow__handle.connectable')).toHaveLength(0);
    const json = JSON.stringify({ side: 'from', path: 'ISA', field: 'ISA06' });
    const dataTransfer = { types: [HANDLE_MIME], getData: () => json, dropEffect: '' };
    fireEvent.dragOver(state, { dataTransfer });
    fireEvent.drop(state, { dataTransfer });
    expect(onChange).not.toHaveBeenCalled();
    // WP-921: each node also has its step grip, "Move step N".
    const names = codes.map((c) =>
      within(c)
        .getByRole('button', { name: /^Edit in code/ })
        .getAttribute('aria-label'),
    );
    expect(new Set(names).size).toBe(2);
    expect(names[0]).toBe("Edit in code: step 4, ctx.state.get<string>('demo-orders', sen…");
    await user.click(within(state).getByRole('button', { name: /^Edit in code: step 4,/ }));
    const line =
      printMapping(x12)
        .split('\n')
        .findIndex((l) => l.includes('ctx.state.get<string>')) + 1;
    expect(onEditInCode).toHaveBeenCalledTimes(1);
    expect(onEditInCode).toHaveBeenCalledWith({ line, at: [3] });
  });

  it('WP-834 AC3 without the Code tab (stub until WP-835) the canvas says which line to open', async () => {
    const user = userEvent.setup();
    render(<MappingCanvas graph={csv} onChange={vi.fn()} />);
    // The step list offers "Edit in code" for a code step, the keyboard path (REQ-WEB-007).
    const row = screen
      .getAllByRole('listitem')
      .find((li) => li.textContent?.includes('segments += 2;'));
    await user.click(
      within(row as HTMLElement).getByRole('button', { name: /Edit step \d+ in code/ }),
    );
    const line =
      printMapping(csv)
        .split('\n')
        .findIndex((l) => l.includes('segments += 2;')) + 1;
    expect(screen.getByRole('status').textContent).toBe(
      `This is code: edit it in the Code tab at line ${line}.`,
    );
  });
});

describe('WP-834 AC4 a counter call added before an existing one', () => {
  it('WP-834 AC4 REQ-SCR-007 both counter calls show their step numbers and print in that order', async () => {
    const user = userEvent.setup();
    const spy = vi.fn();
    render(<Stateful graph={csv} spy={spy} />);
    const form = screen.getByRole('form', { name: 'Add a step' });
    await user.selectOptions(within(form).getByLabelText('Step'), 'counters.next');
    await user.selectOptions(within(form).getByLabelText('Where'), 'Step 2: for each ORDER');
    // Before step 5 (`const ref = ctx.counters.next(…)`, index 2 of the loop's body).
    await user.selectOptions(within(form).getByLabelText('Position'), '2');
    await user.type(within(form).getByLabelText('Variable name'), 'early');
    await user.type(within(form).getByLabelText('Counter key'), 'orders-msgref');
    await user.click(within(form).getByRole('button', { name: 'Add step' }));
    expect(screen.getByRole('status').textContent).toBe('Added a step: Next counter number.');
    const counters = cards('function').filter((c) => c.dataset.label === 'counters.next');
    expect(counters.map((c) => c.dataset.step)).toEqual(['5', '6']);
    for (const c of counters) expect(c.textContent).toContain('Order-bound: counter orders-msgref');
    const printed = printMapping(lastGraph(spy));
    expect(printed.indexOf("const early = ctx.counters.next('orders-msgref')")).toBeLessThan(
      printed.indexOf("const ref = ctx.counters.next('orders-msgref'"),
    );
    // The two calls are never swapped by a move (here every move is off too: the sample has a
    // code step; moves.test.ts covers the counter rule on its own).
    expect(screen.getByRole('button', { name: 'Move step 6 up' })).toHaveProperty('disabled', true);
    expect(screen.getByRole('button', { name: 'Move step 5 down' })).toHaveProperty(
      'disabled',
      true,
    );
  });
});

describe('WP-834 deliverable 3 moves are off when a script has code or calls the canvas cannot check', () => {
  it('WP-834 REQ-WEB-015 REQ-WEB-007 the step list says why, and every move button is off and points to it', async () => {
    const { container } = render(<Stateful graph={csv} />);
    const note = screen.getByText(MOVES_OFF);
    const moves = screen.getAllByRole('button', { name: /^Move step \d+ (up|down)$/ });
    expect(moves).toHaveLength(48);
    for (const button of moves) {
      expect(button).toHaveProperty('disabled', true);
      const described = button.getAttribute('aria-describedby') ?? '';
      expect(document.getElementById(described)).toBe(note);
    }
    // Removing a step is a separate check and stays on where it is safe.
    const removes = screen.getAllByRole('button', { name: /^Remove step \d+$/ });
    expect(removes.some((b) => !(b as HTMLButtonElement).disabled)).toBe(true);
    // REQ-WEB-007: the note and the described buttons pass axe too.
    const result = await axe.run(container, { rules: { 'color-contrast': { enabled: false } } });
    const serious = result.violations.filter(
      (v) => v.impact === 'serious' || v.impact === 'critical',
    );
    expect(serious.map((v) => v.id)).toEqual([]);
  });

  it('WP-834 REQ-WEB-015 a script of canvas steps only shows no reason and offers moves', () => {
    render(<Stateful graph={edifact} />);
    expect(screen.queryByText(/^Moves are off/)).toBeNull();
    const moves = screen.getAllByRole('button', { name: /^Move step \d+ (up|down)$/ });
    expect(moves.some((b) => !(b as HTMLButtonElement).disabled)).toBe(true);
    for (const button of moves) expect(button.getAttribute('aria-describedby')).toBeNull();
  });
});

describe('WP-834 deliverable 1 the Add a step form from the keyboard', () => {
  it('WP-834 a guard with a condition and a message template, and a refusal that says why', async () => {
    const user = userEvent.setup();
    const spy = vi.fn();
    render(<Stateful graph={csv} spy={spy} />);
    const form = screen.getByRole('form', { name: 'Add a step' });
    await user.selectOptions(within(form).getByLabelText('Step'), 'fail');
    await user.selectOptions(within(form).getByLabelText('Where'), 'Step 2: for each ORDER');
    await user.selectOptions(within(form).getByLabelText('Value'), 'Variable: hdr');
    await user.selectOptions(within(form).getByLabelText('Test'), 'is missing');
    await user.type(within(form).getByLabelText('Tenant code'), 'NO_HDR');
    // Pasted: user-event's type() reads braces as key names.
    await user.click(within(form).getByLabelText('Message'));
    await user.paste('no header for {{x}');
    await user.click(within(form).getByRole('button', { name: 'Add step' }));
    expect(printMapping(lastGraph(spy))).toContain(
      "if (!hdr) {\n        return ctx.fail('NO_HDR', 'no header for {x}');",
    );
    // A template naming no visible variable is refused, and nothing changes.
    await user.clear(within(form).getByLabelText('Message'));
    await user.click(within(form).getByLabelText('Message'));
    await user.paste('see {nope}');
    const calls = spy.mock.calls.length;
    await user.click(within(form).getByRole('button', { name: 'Add step' }));
    expect(spy.mock.calls.length).toBe(calls);
    expect(screen.getByRole('status').textContent).toMatch(/^Not changed: .*"nope"/);
  });

  it('WP-834 typed text for a value, and a code-list picker with its columns', async () => {
    const user = userEvent.setup();
    const spy = vi.fn();
    render(<Stateful graph={csv} spy={spy} />);
    const form = screen.getByRole('form', { name: 'Add a step' });
    await user.selectOptions(within(form).getByLabelText('Step'), 'codes.lookup');
    await user.type(within(form).getByLabelText('Variable name'), 'unit');
    await user.selectOptions(within(form).getByLabelText('Code list'), 'Units (units)');
    await user.selectOptions(within(form).getByLabelText('Key'), 'Text…');
    await user.click(within(form).getByLabelText('Key text'));
    await user.paste("PCE'); x(");
    await user.selectOptions(within(form).getByLabelText('Column (optional)'), 'x12');
    await user.click(within(form).getByRole('button', { name: 'Add step' }));
    expect(printMapping(lastGraph(spy))).toContain(
      "const unit = ctx.codes.lookup('units', 'PCE\\'); x(', 'x12');",
    );
  });

  it('WP-834 REQ-WEB-004 a read-only canvas offers no step form and no edits on code nodes', () => {
    render(<MappingCanvas graph={x12} />);
    expect(screen.queryByRole('form', { name: 'Add a step' })).toBeNull();
    expect(document.querySelectorAll('.react-flow__handle.connectable')).toHaveLength(0);
  });

  it('WP-834 REQ-WEB-007 the canvas with code nodes and the step form passes axe with no serious issue', async () => {
    const { container } = render(<Stateful graph={x12} />);
    const result = await axe.run(container, { rules: { 'color-contrast': { enabled: false } } });
    const serious = result.violations.filter(
      (v) => v.impact === 'serious' || v.impact === 'critical',
    );
    expect(serious.map((v) => `${v.id}: ${v.nodes.map((n) => n.target).join(', ')}`)).toEqual([]);
  });
});
