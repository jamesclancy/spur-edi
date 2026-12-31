// @vitest-environment happy-dom
// WP-922 a drop on a mapped field (REQ-WEB-024, Q-1171): the drop, the connection, the map command
// and the "Add a mapping line" form all stop at a confirm dialog before changing a field a step
// already sets; Cancel changes nothing, Replace prints Q-1011's join, Combine prints Q-1171's
// forms; replacing an order-bound call is warned; refusals come before the dialog; focus and the
// status line follow each step (REQ-WEB-007); viewers get no dialog; axe passes with it open.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { isParseFailure, type MappingGraph, printMapping } from '@spur/mapping-graph';
import { parseMapping } from '@spur/mapping-graph/parse';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { Connection } from '@xyflow/react';
import axe from 'axe-core';
import { createElement, useState } from 'react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { MappingCanvas } from '../src/components/mappings/mapping-canvas';
import { dropRequest, graphToCanvas } from '../src/lib/mappings/canvas';
import { isAsk, planWrite, writeChoice } from '../src/lib/mappings/canvas-write';
import type { StudioGrammars } from '../src/lib/mappings/docs';
import { type CandidateGrammar, resolveSide } from '../src/lib/mappings/grammars';
import { HANDLE_MIME } from '../src/lib/mappings/handles';
import { jsonOrderGrammar, packGrammar } from './fixtures/grammars';
import { SECTION_10_SAMPLE } from './fixtures/section-10-sample';

// React Flow's connection gesture needs layout happy-dom lacks, so the canvas's onConnect is
// captured from the ReactFlow props and called as React Flow calls it.
const flow: { onConnect?: (c: Connection) => void } = {};
vi.mock('@xyflow/react', async (original) => {
  const actual = await original<typeof import('@xyflow/react')>();
  return {
    ...actual,
    ReactFlow: (props: Parameters<typeof actual.ReactFlow>[0]) => {
      flow.onConnect = props.onConnect;
      return createElement(actual.ReactFlow, props);
    },
  };
});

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
const side = (layer: unknown) => {
  const r = resolveSide(layer as CandidateGrammar);
  if (!r.ok) throw new Error(r.message);
  return r.side;
};
const grammars: StudioGrammars = { from: side(packGrammar), to: side(jsonOrderGrammar) };

const card = (label: string) => {
  const found = screen.getAllByTestId('canvas-node').find((c) => c.dataset.label === label);
  if (!found) throw new Error(`no node ${label}`);
  return found;
};
const wrapperOf = (label: string) => card(label).closest<HTMLElement>('.react-flow__node');
const dropOn = (el: HTMLElement, data: unknown) => {
  const json = JSON.stringify(data);
  const dataTransfer = {
    types: [HANDLE_MIME],
    getData: (t: string) => (t === HANDLE_MIME ? json : ''),
    dropEffect: '',
  };
  fireEvent.dragOver(el, { dataTransfer });
  fireEvent.drop(el, { dataTransfer });
};
// While the modal dialog is open the rest of the page is hidden from assistive tech, so the status
// line is found with hidden: the dialog's own title and description say the same then.
const status = () => screen.getByRole('status', { hidden: true }).textContent ?? '';
const dialog = () => screen.getByRole('dialog', { name: 'header · orderNumber is already mapped' });
const ASKED = 'header · orderNumber is already mapped in step 4: choose replace or combine.';
const checked = (el: HTMLElement) => (el as HTMLInputElement).checked;
/** The text of the elements an element's aria-describedby names, as a screen reader reads it. */
const description = (el: HTMLElement) =>
  (el.getAttribute('aria-describedby') ?? '')
    .split(' ')
    .map((id) => document.getElementById(id)?.textContent ?? '')
    .join(' ');
/** Lets Radix's focus return (a timeout after the dialog unmounts) run. */
const settle = () => act(() => new Promise((r) => setTimeout(r, 10)));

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
      grammars={grammars}
      onChange={(next) => {
        onChange(next);
        setG(next);
      }}
    />
  );
}

describe('WP-922 AC1 every path to a mapped field opens the dialog and changes nothing until confirmed', () => {
  it('WP-922 AC1 REQ-WEB-024 a drop asks first; Cancel leaves the draft byte-identical and focus on the drop target', async () => {
    const onChange = vi.fn();
    render(<Stateful onChange={onChange} />);
    dropOn(card('header · orderNumber'), { side: 'from', path: 'BGM', field: '1004' });
    expect(onChange).not.toHaveBeenCalled();
    expect(status()).toBe(ASKED);
    const d = dialog();
    expect(d.textContent).toContain('Step 4 sets it.');
    expect(within(d).getByText('po').tagName).toBe('CODE');
    expect(within(d).getByText("inn.value('BGM', '1004')").tagName).toBe('CODE');
    await userEvent.setup().click(within(d).getByRole('button', { name: 'Cancel' }));
    await settle();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(onChange).not.toHaveBeenCalled();
    expect(status()).toBe('Not changed.');
    expect(printMapping(graph)).toBe(PRINTED);
    expect(document.activeElement).toBe(wrapperOf('header · orderNumber'));
  });

  it('WP-922 AC1 AC2 REQ-WEB-024 a connection asks first; Escape cancels, Replace prints the Q-1011 join', async () => {
    const onChange = vi.fn();
    render(<Stateful onChange={onChange} />);
    const canvas = graphToCanvas(graph);
    const id = (label: string) => canvas.nodes.find((n) => n.label === label)?.id as string;
    const connection = {
      source: id('BGM · 1004'),
      target: id('header · orderNumber'),
      sourceHandle: null,
      targetHandle: null,
    };
    act(() => flow.onConnect?.(connection));
    expect(status()).toBe(ASKED);
    fireEvent.keyDown(dialog(), { key: 'Escape' });
    await settle();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(onChange).not.toHaveBeenCalled();
    expect(status()).toBe('Not changed.');

    act(() => flow.onConnect?.(connection));
    expect(
      checked(within(dialog()).getByRole('radio', { name: 'Replace the current value' })),
    ).toBe(true);
    await userEvent.setup().click(within(dialog()).getByRole('button', { name: 'Replace' }));
    expect(onChange).toHaveBeenCalledTimes(1);
    const target = canvas.nodes.find((n) => n.label === 'header · orderNumber');
    const plan = planWrite(
      graph,
      dropRequest(graph, target as never, { path: 'BGM', field: '1004' }),
    );
    if (!isAsk(plan)) throw new Error('not asked');
    expect(onChange.mock.calls[0]?.[0]).toEqual(writeChoice(graph, plan, { mode: 'replace' }));
    expect(printMapping(onChange.mock.calls[0]?.[0])).toContain(
      "    out.set('header', {\n      orderNumber: inn.value('BGM', '1004'),\n      orderDate:",
    );
    expect(status()).toBe('Replaced header · orderNumber in step 4 with BGM · 1004.');
  });

  it('WP-922 AC1 AC7 REQ-WEB-007 the M command reaches the dialog by keyboard; a radio and Enter combine', async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    render(<Stateful onChange={onChange} />);
    const read = wrapperOf('BGM · 1004') as HTMLElement;
    const target = wrapperOf('header · orderNumber') as HTMLElement;
    act(() => read.focus());
    fireEvent.keyDown(read, { key: ' ' });
    act(() => target.focus());
    fireEvent.keyDown(target, { key: ' ' });
    fireEvent.keyDown(target, { key: 'm' });
    expect(onChange).not.toHaveBeenCalled();
    expect(status()).toBe(ASKED);
    // Focus goes into the dialog, to its first choice.
    const replace = within(dialog()).getByRole('radio', { name: 'Replace the current value' });
    expect(dialog().contains(document.activeElement)).toBe(true);
    // Each choice is described by the line it prints.
    const first = within(dialog()).getByRole('radio', {
      name: 'Combine: use the first that is present',
    });
    expect(description(first)).toBe("orderNumber: po ?? inn.value('BGM', '1004'),");
    expect(description(replace)).toBe("orderNumber: inn.value('BGM', '1004'),");
    act(() => first.focus());
    await user.keyboard(' ');
    expect(checked(first)).toBe(true);
    expect(within(dialog()).getByRole('button', { name: 'Combine' })).toBeTruthy();
    await user.keyboard('{Enter}');
    await settle();
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(printMapping(onChange.mock.calls[0]?.[0])).toContain(
      "orderNumber: po ?? inn.value('BGM', '1004'),",
    );
    expect(status()).toBe(
      'Combined header · orderNumber in step 4 with BGM · 1004: the first that is present.',
    );
    // Back on the node M was pressed on, found again after the edit.
    expect(document.activeElement).toBe(wrapperOf('header · orderNumber'));
  });

  it('WP-922 AC1 AC7 REQ-WEB-024 the form asks first; join as text takes a typed separator; focus returns to the form', async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    render(<Stateful onChange={onChange} />);
    const form = screen.getByRole('form', { name: 'Add a mapping line' });
    await user.selectOptions(within(form).getByLabelText('Input field'), 'BGM · 1004');
    await user.selectOptions(within(form).getByLabelText('Output field'), 'header · orderNumber');
    const submit = within(form).getByRole('button', { name: 'Add mapping line' });
    await user.click(submit);
    expect(onChange).not.toHaveBeenCalled();
    expect(status()).toBe(ASKED);
    const separator = within(dialog()).getByLabelText('Separator for join as text');
    await user.clear(separator);
    await user.type(separator, ' / ');
    const join = within(dialog()).getByRole('radio', { name: 'Combine: join as text' });
    expect(checked(join)).toBe(true);
    expect(description(join)).toBe(
      // biome-ignore lint/suspicious/noTemplateCurlyInString: printed mapping text
      "orderNumber: `${po ?? ''} / ${inn.value('BGM', '1004') ?? ''}`,",
    );
    await user.click(within(dialog()).getByRole('button', { name: 'Combine' }));
    await settle();
    expect(printMapping(onChange.mock.calls[0]?.[0])).toContain(
      // biome-ignore lint/suspicious/noTemplateCurlyInString: printed mapping text
      "orderNumber: `${po ?? ''} / ${inn.value('BGM', '1004') ?? ''}`,",
    );
    expect(status()).toBe(
      'Combined header · orderNumber in step 4 with BGM · 1004: joined as text.',
    );
    expect(document.activeElement).toBe(submit);
  });
});

describe('WP-922 refusals, order-bound calls, unmapped fields and viewers', () => {
  it('WP-922 AC4 REQ-WEB-024 the dialog warns when replacing removes a counter call, naming it', () => {
    const counted = graphOf(
      SECTION_10_SAMPLE.replace('orderNumber: po,', "orderNumber: ctx.counters.next('orders'),"),
    );
    render(<MappingCanvas graph={counted} onChange={vi.fn()} />);
    dropOn(card('header · orderNumber'), { side: 'from', path: 'BGM', field: '1004' });
    const replace = within(dialog()).getByRole('radio', { name: 'Replace the current value' });
    expect(description(replace)).toBe(
      "orderNumber: inn.value('BGM', '1004'), Replacing removes counter orders from the current value: that call no longer runs.",
    );
  });

  it('WP-922 deliverable 3 REQ-WEB-024 a refusal shows before the dialog, never after a choice', () => {
    const repeats = graphOf(
      SECTION_10_SAMPLE.replace('orderNumber: po,', "orderNumber: ['A', 'B'],"),
    );
    const onChange = vi.fn();
    render(<MappingCanvas graph={repeats} onChange={onChange} />);
    dropOn(card('header · orderNumber'), { side: 'from', path: 'BGM', field: '1004' });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(onChange).not.toHaveBeenCalled();
    expect(status()).toMatch(/^Not changed: .*holds other fields/);
  });

  it('WP-922 AC6 REQ-WEB-024 a field no step sets yet is written with no dialog, as before', async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    render(<Stateful onChange={onChange} />);
    const form = screen.getByRole('form', { name: 'Add a mapping line' });
    await user.selectOptions(within(form).getByLabelText('Input field'), 'BGM · 1004');
    await user.selectOptions(within(form).getByLabelText('Output field'), 'header · fax');
    await user.click(within(form).getByRole('button', { name: 'Add mapping line' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(printMapping(onChange.mock.calls[0]?.[0])).toContain("fax: inn.value('BGM', '1004'),");
    expect(status()).toBe('Added a mapping line from BGM · 1004 to header · fax.');
  });

  it('WP-922 AC8 REQ-WEB-004 a viewer gets no drop and no dialog', () => {
    render(<MappingCanvas graph={graph} />);
    dropOn(card('header · orderNumber'), { side: 'from', path: 'BGM', field: '1004' });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(status()).toBe('');
  });

  it('WP-922 AC8 REQ-WEB-007 axe finds no serious issue with the dialog open', async () => {
    render(<MappingCanvas graph={graph} onChange={vi.fn()} />);
    dropOn(card('header · orderNumber'), { side: 'from', path: 'BGM', field: '1004' });
    const result = await axe.run(dialog(), { rules: { 'color-contrast': { enabled: false } } });
    const serious = result.violations.filter(
      (v) => v.impact === 'serious' || v.impact === 'critical',
    );
    expect(serious.map((v) => `${v.id}: ${v.nodes.map((n) => n.target).join(', ')}`)).toEqual([]);
  });
});

// AC3: addWrite gets a mode only from the dialog's choice. Only canvas-write.ts calls it; there, the
// one call with a literal mode is the refusal probe, whose graph is never used, and `writeChoice`
// spreads the choice. Outside it, only the dialog calls `writeChoice`, with the confirmed choice.
describe('WP-922 AC3 no caller passes a mode without the dialog', () => {
  const SRC = join(__dirname, '../src');
  const files = (dir: string): string[] =>
    readdirSync(dir).flatMap((f) => {
      const p = join(dir, f);
      return statSync(p).isDirectory() ? files(p) : /\.tsx?$/.test(f) ? [p] : [];
    });
  const all = files(SRC).map((p) => ({
    p: p.slice(SRC.length + 1),
    text: readFileSync(p, 'utf8'),
  }));

  it('WP-922 AC3 REQ-WEB-024 only canvas-write.ts calls addWrite, and a kept write takes the dialog choice', () => {
    expect(all.filter((f) => /\baddWrite\(/.test(f.text)).map((f) => f.p)).toEqual([
      'lib/mappings/canvas-write.ts',
    ]);
    const write = all.find((f) => f.p === 'lib/mappings/canvas-write.ts')?.text ?? '';
    const calls = write.split('\n').filter((l) => /\baddWrite\(/.test(l));
    expect(calls.map((l) => l.trim())).toEqual([
      'if (!(state as { mapped: boolean }).mapped) return addWrite(graph, request);',
      "const probe = addWrite(graph, { ...request, mode: 'replace' });",
      'return addWrite(graph, { ...ask.request, ...choice });',
    ]);
    // The probe only ever returns its refusal.
    expect(write).toMatch(
      /const probe = .*\n\s+if \(isEditFailure\(probe\)\) return probe;\n(?![\s\S]*probe)/,
    );
  });

  it('WP-922 AC3 outside canvas-write.ts only the dialog calls writeChoice, with the confirmed choice', () => {
    const callers = all.filter(
      (f) => f.p !== 'lib/mappings/canvas-write.ts' && /\bwriteChoice\(/.test(f.text),
    );
    expect(callers.map((f) => f.p)).toEqual(['components/mappings/write-choice-dialog.tsx']);
    const dialogText = callers[0]?.text ?? '';
    expect(dialogText.match(/\bwriteChoice\([^)]*\)/g)).toEqual([
      'writeChoice(graph, pending.ask, choice)',
    ]);
    expect(dialogText).toMatch(
      /onConfirm=\{\(choice\) => \{[\s\S]*writeChoice\(graph, pending\.ask, choice\)/,
    );
  });
});
