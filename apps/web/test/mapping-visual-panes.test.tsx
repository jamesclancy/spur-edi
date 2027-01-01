// @vitest-environment happy-dom
// WP-854 the grammar panes in the Visual tab: the input pane left of the canvas and the output pane
// right of it (AC1), drops from the input pane on canvas and output pane fields through the same
// edit path and WP-922's confirm (AC2), from an empty mapping (AC3), required markers (AC4), the
// keyboard path (AC5), read-only panes (AC6), the filter editor (AC7), narrow screens (AC8), axe
// in both themes (AC9).
import { isParseFailure, type MappingGraph, printMapping } from '@spur/mapping-graph';
import { parseMapping } from '@spur/mapping-graph/parse';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import axe from 'axe-core';
import { useState } from 'react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { BELOW_MIN, BESIDE_MIN, paneLayout } from '../src/components/mappings/canvas-panes';
import { MappingCanvas } from '../src/components/mappings/mapping-canvas';
import type { StudioGrammars } from '../src/lib/mappings/docs';
import { type CandidateGrammar, resolveSide } from '../src/lib/mappings/grammars';
import { HANDLE_MIME } from '../src/lib/mappings/handles';
import { mappingSkeleton } from '../src/lib/mappings/types';
import { jsonOrderGrammar, packGrammar } from './fixtures/grammars';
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
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  document.documentElement.classList.remove('dark');
});

const graphOf = (source: string): MappingGraph => {
  const g = parseMapping(source);
  if (isParseFailure(g)) throw new Error(g.reason);
  return g;
};
const CODES_3035 = [
  { code: 'BY', meaning: 'Buying party' },
  { code: 'SU', meaning: 'Selling party' },
];
const side = (layer: unknown) => {
  const r = resolveSide(layer as CandidateGrammar, (id) =>
    id === 'edifact_3035' ? CODES_3035 : undefined,
  );
  if (!r.ok) throw new Error(r.message);
  return r.side;
};
const grammars: StudioGrammars = { from: side(packGrammar), to: side(jsonOrderGrammar) };
const sample = graphOf(SECTION_10_SAMPLE);
const empty = graphOf(
  mappingSkeleton(
    { editype: 'edifact', messageType: 'ORDERS_D96A' },
    { editype: 'json', messageType: 'acme_order_v1' },
  ),
);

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
      grammars={grammars}
      onChange={(next) => {
        onChange(next);
        setG(next);
      }}
    />
  );
}

const inputTree = () => screen.getByRole('tree', { name: 'Input grammar' });
const outputTree = () => screen.getByRole('tree', { name: 'Output grammar' });
const item = (tree: HTMLElement, key: string) => {
  const el = tree.querySelector<HTMLElement>(`[role="treeitem"][data-key="${CSS.escape(key)}"]`);
  if (!el) throw new Error(`no tree item ${key}`);
  return el;
};
/** Opens a closed node of a pane (a click toggles it). */
const expand = (tree: HTMLElement, key: string) => {
  const el = item(tree, key);
  if (el.getAttribute('aria-expanded') !== 'true') fireEvent.click(el);
};
const card = (label: string) => {
  const found = screen.getAllByTestId('canvas-node').find((c) => c.dataset.label === label);
  if (!found) throw new Error(`no node ${label}`);
  return found;
};
// The canvas's status line; the filter editor's preview is an <output>, a status too.
const status = () =>
  screen.getAllByRole('status', { hidden: true }).find((el) => el.tagName === 'P')?.textContent ??
  '';

/** Starts a drag on a pane item and returns the data it set, as the browser carries it. */
const dragFrom = (el: HTMLElement) => {
  const data = new Map<string, string>();
  fireEvent.dragStart(el, {
    dataTransfer: { setData: (t: string, v: string) => data.set(t, v), effectAllowed: '' },
  });
  return data;
};
/** Drags over and drops on `el`; returns whether the drag over was accepted (default prevented). */
const dropOn = (el: HTMLElement, data: Map<string, string>) => {
  const dataTransfer = {
    types: [...data.keys()],
    getData: (t: string) => data.get(t) ?? '',
    dropEffect: '',
  };
  const accepted = !fireEvent.dragOver(el, { dataTransfer });
  fireEvent.drop(el, { dataTransfer });
  return accepted;
};
const bgm1004 = () => {
  expand(inputTree(), 'BGM');
  return item(inputTree(), 'BGM#1004');
};

describe('WP-854 AC1 the panes beside the canvas', () => {
  it('WP-854 AC1 REQ-WEB-015 the input pane comes before the canvas and the output pane after it', () => {
    render(<MappingCanvas graph={sample} grammars={grammars} onChange={() => {}} />);
    const input = screen.getByRole('region', { name: 'Input grammar pane' });
    const output = screen.getByRole('region', { name: 'Output grammar pane' });
    const canvas = screen.getByTestId('mapping-canvas');
    expect(input.compareDocumentPosition(canvas) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(canvas.compareDocumentPosition(output) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // Built from the studio's grammars: the ORDERS segments and the JSON order's records.
    expect(item(inputTree(), 'BGM')).toBeTruthy();
    expect(item(outputTree(), 'header')).toBeTruthy();
    // The paths the mapping reads are listed in the input pane.
    expect(screen.getByRole('list', { name: 'Paths this mapping reads' })).toBeTruthy();
  });
});

describe('WP-854 AC2 drops from the input pane', () => {
  it('WP-854 AC2 REQ-WEB-024 a pane field dropped on a mapped canvas field asks first, then replaces', async () => {
    const onChange = vi.fn();
    render(<Stateful start={sample} onChange={onChange} />);
    const data = dragFrom(bgm1004());
    expect(data.get(HANDLE_MIME)).toBe(
      JSON.stringify({ side: 'from', path: 'BGM', field: '1004' }),
    );
    dropOn(card('header · orderNumber'), data);
    expect(onChange).not.toHaveBeenCalled();
    const d = screen.getByRole('dialog', { name: 'header · orderNumber is already mapped' });
    await userEvent.setup().click(within(d).getByRole('button', { name: 'Replace' }));
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(printMapping(onChange.mock.calls[0]?.[0])).toContain(
      "orderNumber: inn.value('BGM', '1004'),",
    );
  });

  it('WP-854 AC2 REQ-WEB-015 a pane field dropped on an unmapped output pane field adds a line to its write', () => {
    const onChange = vi.fn();
    render(<Stateful start={sample} onChange={onChange} />);
    const data = dragFrom(bgm1004());
    expand(outputTree(), 'header');
    const accepted = dropOn(item(outputTree(), 'header#fax'), data);
    expect(accepted).toBe(true);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(onChange).toHaveBeenCalledTimes(1);
    const printed = printMapping(onChange.mock.calls[0]?.[0]);
    // Joined to the existing header write (one out.set('header', …)), not a second one.
    expect(printed.match(/out\.set\('header'/g)).toHaveLength(1);
    expect(printed).toContain("fax: inn.value('BGM', '1004')");
    expect(status()).toBe('Added a mapping line from BGM · 1004 to header · fax.');
  });

  it('WP-854 AC2 REQ-WEB-024 a pane field dropped on a mapped output pane field opens the same dialog', async () => {
    const onChange = vi.fn();
    render(<Stateful start={sample} onChange={onChange} />);
    const data = dragFrom(bgm1004());
    expand(outputTree(), 'header');
    dropOn(item(outputTree(), 'header#orderNumber'), data);
    expect(onChange).not.toHaveBeenCalled();
    const d = screen.getByRole('dialog', { name: 'header · orderNumber is already mapped' });
    await userEvent.setup().click(within(d).getByRole('button', { name: 'Cancel' }));
    expect(onChange).not.toHaveBeenCalled();
    expect(status()).toBe('Not changed.');
  });

  it('WP-854 AC2 only an input field can be dropped on an output pane field', () => {
    const onChange = vi.fn();
    render(<Stateful start={sample} onChange={onChange} />);
    const data = dragFrom(item(inputTree(), 'BGM'));
    expand(outputTree(), 'header');
    dropOn(item(outputTree(), 'header#fax'), data);
    expect(onChange).not.toHaveBeenCalled();
    expect(status()).toBe('Drop an input field on an output field.');
    // A group or record of the output pane is no drop target.
    expect(dropOn(item(outputTree(), 'header'), dragFrom(bgm1004()))).toBe(false);
  });
});

describe('WP-854 AC3 AC4 from an empty mapping, with required markers', () => {
  it('WP-854 AC3 AC4 REQ-GRM-015 an empty mapping maps a field from the panes and the required marker clears', () => {
    const onChange = vi.fn();
    render(<Stateful start={empty} onChange={onChange} />);
    expand(outputTree(), 'header');
    expect(item(outputTree(), 'header#orderNumber').textContent).toContain('required, not written');
    expect(item(outputTree(), 'header#orderNumber').dataset.required).toBe('missing');
    dropOn(item(outputTree(), 'header#orderNumber'), dragFrom(bgm1004()));
    expect(onChange).toHaveBeenCalledTimes(1);
    const printed = printMapping(onChange.mock.calls[0]?.[0]);
    expect(printed).toContain("out.set('header', {");
    expect(printed).toContain("orderNumber: inn.value('BGM', '1004')");
    expect(graphOf(printed)).toBeTruthy();
    expect(item(outputTree(), 'header#orderNumber').textContent).not.toContain('not written');
    expect(item(outputTree(), 'header#orderNumber').dataset.required).toBe('set');
    // The new line shows on the canvas too.
    expect(card('header · orderNumber')).toBeTruthy();
  });
});

describe('WP-854 AC5 the keyboard path', () => {
  it('WP-854 AC5 REQ-WEB-007 select in the input pane, select in the output pane, press M', async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    render(<Stateful start={empty} onChange={onChange} />);
    const bgm = item(inputTree(), 'BGM');
    bgm.focus();
    await user.keyboard('{Enter}');
    item(inputTree(), 'BGM#1004').focus();
    await user.keyboard('{Enter}');
    expect(status()).toBe('Chose BGM · 1004 as the input field.');
    item(outputTree(), 'header').focus();
    await user.keyboard('{Enter}');
    const target = item(outputTree(), 'header#orderNumber');
    target.focus();
    await user.keyboard(' ');
    expect(status()).toBe('Chose header · orderNumber as the output field. Press M to map.');
    await user.keyboard('m');
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(printMapping(onChange.mock.calls[0]?.[0])).toContain(
      "orderNumber: inn.value('BGM', '1004')",
    );
    expect(status()).toBe('Added a mapping line from BGM · 1004 to header · orderNumber.');
  });

  it('WP-854 AC5 M in the search box types, and M with nothing chosen says what to choose', async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    render(<Stateful start={empty} onChange={onChange} />);
    const search = screen.getByRole('searchbox', { name: 'Search Input grammar' });
    await user.type(search, 'm');
    expect((search as HTMLInputElement).value).toBe('m');
    await user.clear(search);
    item(outputTree(), 'header').focus();
    await user.keyboard('m');
    expect(onChange).not.toHaveBeenCalled();
    expect(status()).toBe('Not changed: Choose an input field and an output field.');
  });
});

describe('WP-854 AC6 read-only panes', () => {
  it('WP-854 AC6 REQ-WEB-004 without onChange the panes browse with no drag and no drop', () => {
    render(<MappingCanvas graph={sample} grammars={grammars} />);
    const bgm = bgm1004();
    expect(bgm.getAttribute('draggable')).toBe('false');
    expect(dragFrom(bgm).size).toBe(0);
    expand(outputTree(), 'header');
    const fax = item(outputTree(), 'header#fax');
    const data = new Map([
      [HANDLE_MIME, JSON.stringify({ side: 'from', path: 'BGM', field: '1004' })],
    ]);
    expect(dropOn(fax, data)).toBe(false);
    // Browsing still works: hints show, and no filter editor or map command is offered.
    expect(screen.getByRole('region', { name: 'Output grammar pane' })).toBeTruthy();
    fireEvent.keyDown(fax, { key: 'm' });
    expect(status()).toBe('');
    expect(screen.queryByRole('form', { name: /Filter on/ })).toBeNull();
  });
});

describe('WP-854 AC7 the filter editor', () => {
  it('WP-854 AC7 REQ-WEB-015 selecting an input segment opens the filter editor; Apply fills the next line filter', async () => {
    const user = userEvent.setup();
    render(<Stateful start={sample} onChange={() => {}} />);
    expect(screen.getByText('Select an input segment or field to filter it.')).toBeTruthy();
    expand(inputTree(), 'SG2');
    fireEvent.click(item(inputTree(), 'SG2/NAD'));
    const form = screen.getByRole('form', { name: 'Filter on NAD' });
    await user.selectOptions(within(form).getByLabelText('Field'), '3035');
    await user.click(within(form).getByRole('button', { name: /BY Buying party/ }));
    await user.click(within(form).getByRole('button', { name: 'Apply filter' }));
    expect((screen.getByLabelText('Only where (optional)') as HTMLInputElement).value).toBe(
      '3035=BY',
    );
    expect(status()).toBe('Filter 3035=BY set for the next mapping line.');
  });
});

describe('WP-854 AC8 narrow screens', () => {
  /** Gives every element `width` px, so the canvas area measures that wide. */
  const width = (px: number) =>
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({
      width: px,
      height: 560,
      x: 0,
      y: 0,
      top: 0,
      left: 0,
      right: px,
      bottom: 560,
      toJSON: () => ({}),
    } as DOMRect);
  const details = (name: string) =>
    screen.getByText(name, { selector: 'summary' }).closest('details') as HTMLDetailsElement;
  const follows = (a: Element, b: Element) =>
    (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;

  it('WP-854 AC8 with room for one column the panes go below the canvas, closed, and open with their toggle', async () => {
    width(400);
    render(<MappingCanvas graph={sample} grammars={grammars} onChange={() => {}} />);
    expect(details('Input grammar').open).toBe(false);
    expect(details('Output grammar').open).toBe(false);
    expect(follows(screen.getByTestId('mapping-canvas'), details('Input grammar'))).toBe(true);
    await userEvent.setup().click(screen.getByText('Input grammar', { selector: 'summary' }));
    expect(details('Input grammar').open).toBe(true);
    expect(details('Output grammar').open).toBe(false);
  });

  it('WP-854 AC8 with room for two columns the panes sit below the canvas, input left of output, open', () => {
    width(700);
    render(<MappingCanvas graph={sample} grammars={grammars} onChange={() => {}} />);
    const canvas = screen.getByTestId('mapping-canvas');
    expect(canvas.className).toContain('col-span-2');
    expect(follows(canvas, details('Input grammar'))).toBe(true);
    expect(follows(details('Input grammar'), details('Output grammar'))).toBe(true);
    expect(details('Input grammar').open).toBe(true);
    expect(details('Output grammar').open).toBe(true);
  });

  it('WP-854 AC1 AC8 with room for three columns the panes sit beside the canvas, open', () => {
    width(1200);
    render(<MappingCanvas graph={sample} grammars={grammars} onChange={() => {}} />);
    const canvas = screen.getByTestId('mapping-canvas');
    expect(follows(details('Input grammar'), canvas)).toBe(true);
    expect(follows(canvas, details('Output grammar'))).toBe(true);
    expect(details('Input grammar').open).toBe(true);
    expect(details('Output grammar').open).toBe(true);
  });

  it('WP-854 AC8 the layout follows the width of the canvas area', () => {
    expect(paneLayout(0)).toBe('beside');
    expect(paneLayout(BESIDE_MIN)).toBe('beside');
    expect(paneLayout(BESIDE_MIN - 1)).toBe('below');
    expect(paneLayout(BELOW_MIN)).toBe('below');
    expect(paneLayout(BELOW_MIN - 1)).toBe('narrow');
  });
});

describe('WP-854 AC9 axe', () => {
  for (const theme of ['light', 'dark'] as const) {
    it(`WP-854 AC9 REQ-WEB-007 the canvas with both panes passes axe (${theme})`, async () => {
      if (theme === 'dark') document.documentElement.classList.add('dark');
      const { container } = render(
        <main>
          <MappingCanvas graph={sample} grammars={grammars} onChange={() => {}} />
        </main>,
      );
      expand(inputTree(), 'BGM');
      fireEvent.click(item(inputTree(), 'BGM'));
      await act(async () => {});
      const result = await axe.run(container, {
        runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'] },
        // happy-dom has no layout, so contrast is checked by the Playwright axe run (WP-836).
        rules: { 'color-contrast': { enabled: false } },
      });
      expect(result.passes.map((p) => p.id)).toEqual(
        expect.arrayContaining(['aria-required-children', 'label']),
      );
      const blocking = result.violations.filter(
        (v) => v.impact === 'serious' || v.impact === 'critical',
      );
      expect(blocking.map((v) => `${v.id}: ${v.nodes[0]?.html}`)).toEqual([]);
    });
  }
});
