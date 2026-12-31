// @vitest-environment happy-dom
// WP-921 drag to reorder steps (REQ-WEB-022, REQ-WEB-015, REQ-WEB-007, REQ-WEB-004): a step's grip
// on the canvas and its row's grip in the step list drag it to the places moveTargets allows, and
// nowhere else; "Move to", Up and Down are the single-pointer and keyboard alternatives; each
// start, target, result, refusal and cancel is announced; moves off and viewers get no drag.
import {
  isEditFailure,
  isParseFailure,
  listSteps,
  type MappingGraph,
  moveStep,
  moveTargets,
  printMapping,
  type Step,
  type StepPath,
  stepAt,
} from '@spur/mapping-graph';
import { parseMapping } from '@spur/mapping-graph/parse';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import axe from 'axe-core';
import { useState } from 'react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { MappingCanvas } from '../src/components/mappings/mapping-canvas';
import { graphToCanvas } from '../src/lib/mappings/canvas';
import { blockedMessage, stepMoves } from '../src/lib/mappings/canvas-moves';
import { SECTION_10_SAMPLE, sampleMapping } from './fixtures/section-10-sample';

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
/** The section 10 example and the WP-207 samples whose moves are on. */
const MOVABLE: Array<[string, string]> = [
  ['the section 10 example', SECTION_10_SAMPLE],
  ['orders-skip-and-fail', sampleMapping('orders-skip-and-fail')],
];
const graph = graphOf(SECTION_10_SAMPLE);
const key = (at: StepPath) => at.join('.');
const status = () => screen.getByRole('status').textContent ?? '';
const lastGraph = (fn: ReturnType<typeof vi.fn>): MappingGraph => fn.mock.calls.at(-1)?.[0];

/** The canvas nodes of the step at `at`. */
const nodesOf = (at: StepPath) =>
  screen.getAllByTestId('canvas-node').filter((n) => n.dataset.dropAt === key(at));
const rowOf = (at: StepPath) => {
  const row = document.querySelector<HTMLElement>(`li[data-at="${key(at)}"]`);
  if (!row) throw new Error(`no row ${key(at)}`);
  return row;
};
const nodeGrip = (at: StepPath) => {
  const node = nodesOf(at)[0];
  if (!node) throw new Error(`no node of step ${key(at)}`);
  return within(node).getByRole('button', { name: /^Move step \d+$/ });
};
const rowGrip = (at: StepPath) => {
  const grip = rowOf(at).querySelector<HTMLElement>('[data-grip]');
  if (!grip) throw new Error(`no grip on row ${key(at)}`);
  return grip;
};

const pointer = { pointerId: 1, button: 0, isPrimary: true };
/** Presses `grip` and moves the pointer over `over` (far enough to start a drag). */
function dragOver(grip: HTMLElement, over: HTMLElement) {
  act(() => {
    fireEvent.pointerDown(grip, { ...pointer, clientX: 0, clientY: 0 });
  });
  act(() => {
    fireEvent.pointerMove(over, { ...pointer, clientX: 40, clientY: 40 });
  });
}
function release(on: HTMLElement) {
  act(() => {
    fireEvent.pointerUp(on, { ...pointer, clientX: 40, clientY: 40 });
  });
}

/**
 * The pieces (line break, comments, statement) of every step, in any order, but the loops that
 * hold the moved step at `moved` (their body's order changed).
 */
function pieces(source: string, g: MappingGraph, moved: StepPath): string[] {
  const holds = (at: StepPath) => at.length < moved.length && at.every((x, i) => x === moved[i]);
  const all = listSteps(g)
    .filter(({ at }) => !holds(at))
    .map(({ step }: { step: Step }) => {
      const l = step.layout;
      if (!l) throw new Error('a step has no layout');
      return source.slice(l.lead, l.trail);
    });
  return all.sort();
}

function Stateful({
  start,
  onChange,
}: {
  start: MappingGraph;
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

describe('WP-921 AC1 a canvas drop and a step-list drop are moveStep', () => {
  for (const [name, source] of MOVABLE) {
    it(`WP-921 AC1 REQ-WEB-022 REQ-WEB-015 every allowed move of ${name}, by canvas and by step list`, () => {
      const g = graphOf(source);
      let moves = 0;
      for (const { at } of listSteps(g)) {
        for (const to of moveTargets(g, at).allowed) {
          const target = [...at.slice(0, -1), to];
          const expected = moveStep(g, at, to);
          if (isEditFailure(expected)) throw new Error(expected.reason);
          for (const how of ['canvas', 'list'] as const) {
            const onChange = vi.fn();
            const { unmount } = render(<MappingCanvas graph={g} onChange={onChange} />);
            const over = how === 'canvas' ? (nodesOf(target)[0] as HTMLElement) : rowOf(target);
            dragOver(how === 'canvas' ? nodeGrip(at) : rowGrip(at), over);
            release(over);
            expect(onChange, `${how} ${key(at)} to ${to}`).toHaveBeenCalledTimes(1);
            const moved = lastGraph(onChange);
            expect(moved).toEqual(expected);
            // The printed script: the moved step and every other step keep their text.
            const printed = printMapping(moved, { original: source });
            expect(pieces(printed, graphOf(printed), at)).toEqual(pieces(source, g, at));
            unmount();
            moves += 1;
          }
        }
      }
      expect(moves).toBeGreaterThan(0);
    });
  }
});

describe('WP-921 AC2 no refused place is ever a drop target', () => {
  for (const [name, source] of MOVABLE) {
    it(`WP-921 AC2 REQ-WEB-022 for every step of ${name}, the highlighted nodes and rows are moveTargets' allowed set`, () => {
      const g = graphOf(source);
      const { unmount } = render(<MappingCanvas graph={g} onChange={vi.fn()} />);
      for (const { at } of listSteps(g)) {
        const targets = moveTargets(g, at);
        if (targets.allowed.length === 0) continue;
        dragOver(nodeGrip(at), document.body);
        const scope = key(at.slice(0, -1));
        const sibling = (k: string | undefined) =>
          k !== undefined && k.split('.').length === at.length && k.startsWith(scope);
        const allowed = targets.allowed.map((to) => key([...at.slice(0, -1), to]));
        const highlighted = screen
          .getAllByTestId('canvas-node')
          .filter((n) => n.dataset.drop === 'allowed')
          .map((n) => n.dataset.dropAt);
        expect(new Set(highlighted), `nodes for ${key(at)}`).toEqual(new Set(allowed));
        expect(highlighted.every(sibling)).toBe(true);
        const rows = Array.from(document.querySelectorAll<HTMLElement>('li[data-drop="allowed"]'));
        expect(rows.map((r) => r.dataset.at)).toEqual(allowed);
        act(() => {
          fireEvent.keyDown(window, { key: 'Escape' });
        });
      }
      unmount();
    });
  }

  it("WP-921 AC2 a refused place reports the library's reason on hover and on drop, and changes nothing", () => {
    const onChange = vi.fn();
    render(<MappingCanvas graph={graph} onChange={onChange} />);
    // Step 4 (the header write) cannot pass the `out` it writes.
    const reason = moveTargets(graph, [3]).refused.find((r) => r.to === 0)?.reason as string;
    expect(reason).toBeTruthy();
    dragOver(rowGrip([3]), rowOf([0]));
    expect(status()).toBe(`Step 4 cannot go there: ${reason}.`);
    expect(rowOf([0]).dataset.drop).toBe('refused');
    expect(rowOf([0]).textContent).toContain(reason);
    expect(rowOf([0]).dataset.insert).toBeUndefined();
    release(rowOf([0]));
    expect(onChange).not.toHaveBeenCalled();
    expect(status()).toBe(`Not moved: ${reason}.`);
    // The same on the canvas.
    dragOver(nodeGrip([3]), nodesOf([0])[0] as HTMLElement);
    expect(status()).toBe(`Step 4 cannot go there: ${reason}.`);
    release(nodesOf([0])[0] as HTMLElement);
    expect(onChange).not.toHaveBeenCalled();
  });

  it('WP-921 deliverable 3 an allowed row shows an insertion line where the step lands; a drop elsewhere changes nothing', () => {
    const onChange = vi.fn();
    render(<MappingCanvas graph={graph} onChange={onChange} />);
    dragOver(rowGrip([3]), rowOf([2]));
    expect(rowOf([2]).dataset.insert).toBe('before');
    expect(status()).toBe('Drop to move step 4 before step 3: ctx.setBusinessRef(po);.');
    act(() => {
      fireEvent.pointerMove(document.body, { ...pointer, clientX: 80, clientY: 80 });
    });
    expect(rowOf([2]).dataset.insert).toBeUndefined();
    release(document.body);
    expect(onChange).not.toHaveBeenCalled();
    expect(status()).toBe('Not moved: drop step 4 on a highlighted step.');
    expect(document.querySelectorAll('[data-drop]')).toHaveLength(0);
    // Down the list, the line goes after the step it passes.
    dragOver(rowGrip([2]), rowOf([3]));
    expect(rowOf([3]).dataset.insert).toBe('after');
  });
});

describe('WP-921 AC3 moves off: no drag, "Move to" disabled with the reason', () => {
  const off = graphOf(sampleMapping('csv-orders-to-edifact'));
  const reason = graphToCanvas(off).movesOff as string;

  it('WP-921 AC3 REQ-WEB-022 no grip starts a drag, and an attempt announces the reason', () => {
    const onChange = vi.fn();
    render(<MappingCanvas graph={off} onChange={onChange} />);
    expect(reason).toBeTruthy();
    const message = blockedMessage(stepMoves(off, graphToCanvas(off), [0]));
    dragOver(nodeGrip([0]), nodesOf([1])[0] as HTMLElement);
    expect(status()).toBe(message);
    expect(document.querySelectorAll('[data-drop]')).toHaveLength(0);
    release(nodesOf([1])[0] as HTMLElement);
    dragOver(rowGrip([0]), rowOf([1]));
    expect(status()).toBe(message);
    expect(document.querySelectorAll('[data-drop]')).toHaveLength(0);
    release(rowOf([1]));
    expect(onChange).not.toHaveBeenCalled();
  });

  it('WP-921 AC3 the "Move to" menu is disabled with the reason as its description', async () => {
    render(<MappingCanvas graph={off} onChange={vi.fn()} />);
    const button = within(rowOf([0])).getByRole('button', { name: 'Move to: step 1' });
    expect(button.getAttribute('aria-disabled')).toBe('true');
    const described = (button.getAttribute('aria-describedby') ?? '')
      .split(' ')
      .map((id) => document.getElementById(id)?.textContent)
      .join(' ');
    expect(described).toContain(reason);
    await userEvent.click(button);
    expect(screen.queryByRole('menu')).toBeNull();
    expect(status()).toBe(blockedMessage(stepMoves(off, graphToCanvas(off), [0])));
  });
});

describe('WP-921 AC5 single-pointer and keyboard alternatives, announced', () => {
  it('WP-921 AC5 REQ-WEB-007 "Move to" lists only the allowed places, by keyboard, and focus follows the step', async () => {
    const onChange = vi.fn();
    render(<Stateful start={graph} onChange={onChange} />);
    const button = within(rowOf([3])).getByRole('button', { name: 'Move to: step 4' });
    button.focus();
    await userEvent.keyboard('{Enter}');
    // Radix names the menu by its trigger.
    const menu = screen.getByRole('menu', { name: 'Move to: step 4' });
    expect(
      within(menu)
        .getAllByRole('menuitem')
        .map((i) => i.textContent),
    ).toEqual(stepMoves(graph, graphToCanvas(graph), [3]).choices.map((c) => c.label));
    await userEvent.keyboard('{ArrowDown}');
    expect(status()).toBe('Drop to move step 4 before step 3: ctx.setBusinessRef(po);.');
    await userEvent.keyboard('{Enter}');
    expect(lastGraph(onChange)).toEqual(moveStep(graph, [3], 2));
    expect(status()).toBe('Moved step 4 to step 3.');
    expect(screen.queryByRole('menu')).toBeNull();
    expect(document.activeElement).toBe(
      within(rowOf([2])).getByRole('button', { name: 'Move to: step 3' }),
    );
  });

  it('WP-921 AC5 one click opens "Move to" and one click picks a place (single pointer)', async () => {
    const onChange = vi.fn();
    render(<MappingCanvas graph={graph} onChange={onChange} />);
    await userEvent.click(within(rowOf([2])).getByRole('button', { name: 'Move to: step 3' }));
    await userEvent.click(
      screen.getByRole('menuitem', { name: "After step 4: out.set('header', { …" }),
    );
    expect(lastGraph(onChange)).toEqual(moveStep(graph, [2], 3));
  });

  it('WP-921 AC5 T on a focused canvas node opens its step\'s "Move to" menu; clicking a grip does too', async () => {
    const onChange = vi.fn();
    render(<Stateful start={graph} onChange={onChange} />);
    const node = nodesOf([3])[0]?.closest<HTMLElement>('.react-flow__node') as HTMLElement;
    act(() => node.focus());
    act(() => {
      fireEvent.keyDown(node, { key: 't' });
    });
    const menu = await screen.findByRole('menu');
    await userEvent.click(within(menu).getByRole('menuitem'));
    expect(lastGraph(onChange)).toEqual(moveStep(graph, [3], 2));
    expect(status()).toBe('Moved step 4 to step 3.');
    // Focus follows the moved step to its node (WCAG 2.4.3).
    expect((document.activeElement as HTMLElement).dataset.id).toBe(
      nodesOf([2])[0]?.closest<HTMLElement>('.react-flow__node')?.dataset.id,
    );
    // A click on a grip, with no drag, opens the same menu.
    await userEvent.click(nodeGrip([2]));
    expect(await screen.findByRole('menu')).toBeTruthy();
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('WP-921 AC5 T on a step that cannot move announces why; Up and Down stay', () => {
    render(<MappingCanvas graph={graph} onChange={vi.fn()} />);
    const node = nodesOf([5])[0]?.closest<HTMLElement>('.react-flow__node') as HTMLElement;
    act(() => node.focus());
    act(() => {
      fireEvent.keyDown(node, { key: 'T' });
    });
    expect(screen.queryByRole('menu')).toBeNull();
    expect(status()).toBe('Step 10 cannot move: A return or continue step does not move.');
    expect(within(rowOf([3])).getByRole('button', { name: 'Move step 4 up' })).toBeTruthy();
    expect(within(rowOf([3])).getByRole('button', { name: 'Move step 4 down' })).toBeTruthy();
  });

  it('WP-921 AC5 a drag announces its start and is cancelled with Escape', () => {
    const onChange = vi.fn();
    render(<MappingCanvas graph={graph} onChange={onChange} />);
    dragOver(nodeGrip([3]), document.body);
    expect(status()).toBe('Moving step 4. 1 place allowed. Press Escape to cancel.');
    expect(nodesOf([3]).every((n) => n.dataset.drop === 'source')).toBe(true);
    act(() => {
      fireEvent.keyDown(window, { key: 'Escape' });
    });
    expect(status()).toBe('Move cancelled. Step 4 stays where it was.');
    expect(document.querySelectorAll('[data-drop]')).toHaveLength(0);
    release(nodesOf([2])[0] as HTMLElement);
    expect(onChange).not.toHaveBeenCalled();
  });

  it('WP-921 AC5 a drop on the canvas announces the result and focus follows the moved step', () => {
    const onChange = vi.fn();
    render(<Stateful start={graph} onChange={onChange} />);
    const over = nodesOf([2])[0] as HTMLElement;
    dragOver(nodeGrip([3]), over);
    expect(over.dataset.drop).toBe('over');
    release(over);
    expect(status()).toBe('Moved step 4 to step 3.');
    expect((document.activeElement as HTMLElement).dataset.id).toBe(
      nodesOf([2])[0]?.closest<HTMLElement>('.react-flow__node')?.dataset.id,
    );
  });

  it('WP-921 AC6 REQ-WEB-007 axe finds no serious issue with a drag in progress or the menu open', async () => {
    render(<MappingCanvas graph={graph} onChange={vi.fn()} />);
    const blocking = async () => {
      const result = await axe.run(document.body, {
        rules: { 'color-contrast': { enabled: false }, region: { enabled: false } },
      });
      return result.violations.filter((v) => v.impact === 'serious' || v.impact === 'critical');
    };
    dragOver(rowGrip([3]), rowOf([0]));
    expect(await blocking()).toEqual([]);
    act(() => {
      fireEvent.keyDown(window, { key: 'Escape' });
    });
    await userEvent.click(within(rowOf([3])).getByRole('button', { name: 'Move to: step 4' }));
    expect(screen.getByRole('menu')).toBeTruthy();
    expect(await blocking()).toEqual([]);
  });
});

describe('WP-921 deliverable 6 viewers get no drag', () => {
  it('WP-921 AC6 REQ-WEB-004 a viewer sees no grips, no "Move to" and no drop targets', () => {
    render(<MappingCanvas graph={graph} />);
    expect(
      screen.queryAllByRole('button', { name: /^Move (step \d+|to: step \d+)$/ }),
    ).toHaveLength(0);
    expect(document.querySelectorAll('[data-grip]')).toHaveLength(0);
    const node = nodesOf([3])[0] as HTMLElement;
    act(() => {
      fireEvent.pointerDown(node, { ...pointer, clientX: 0, clientY: 0 });
      fireEvent.pointerMove(nodesOf([2])[0] as HTMLElement, {
        ...pointer,
        clientX: 40,
        clientY: 40,
      });
    });
    expect(document.querySelectorAll('[data-drop]')).toHaveLength(0);
    const wrapper = node.closest<HTMLElement>('.react-flow__node') as HTMLElement;
    act(() => wrapper.focus());
    act(() => {
      fireEvent.keyDown(wrapper, { key: 't' });
    });
    expect(screen.queryByRole('menu')).toBeNull();
    expect(stepAt(graph, [3])).toBeDefined();
  });
});
