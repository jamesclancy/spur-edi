// @vitest-environment happy-dom
// WP-832 the visual mapper's grammar tree panes and qualifier filter editor with the sample
// grammars: graph paths resolve in the panes with their documentation (AC1), required output
// markers (AC2), the filter editor (AC3), keyboard use and axe (AC4), and long trees virtualised.
import { isParseFailure, type MappingGraph } from '@spur/mapping-graph';
import { parseMapping } from '@spur/mapping-graph/parse';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import axe from 'axe-core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { FilterEditor } from '../src/components/mappings/filter-editor';
import { GrammarPane } from '../src/components/mappings/grammar-pane';
import type { SideGrammar } from '../src/lib/mappings/docs';
import { parseFilteredStep } from '../src/lib/mappings/filters';
import { type CandidateGrammar, resolveSide } from '../src/lib/mappings/grammars';
import { graphRefs, HANDLE_MIME } from '../src/lib/mappings/handles';
import { jsonOrderGrammar, ordersPack, packGrammar, SECTION_10_MAPPING } from './fixtures/grammars';
import { nameContainsText } from './fixtures/label-in-name';

const CODES_3035 = [
  { code: 'BY', meaning: 'Buying party' },
  { code: 'SU', meaning: 'Selling party' },
  { code: 'DP', meaning: 'Ship-to party' },
];
const side = (layer: unknown): SideGrammar => {
  const r = resolveSide(layer as CandidateGrammar, (id) =>
    id === 'edifact_3035' ? CODES_3035 : undefined,
  );
  if (!r.ok) throw new Error(r.message);
  return r.side;
};
const from = side(packGrammar);
const to = side(jsonOrderGrammar);

const graphOf = (source: string): MappingGraph => {
  const g = parseMapping(source);
  if (isParseFailure(g)) throw new Error(g.reason);
  return g;
};
const refs = graphRefs(graphOf(SECTION_10_MAPPING));

afterEach(cleanup);

const item = (tree: HTMLElement, key: string) =>
  tree.querySelector<HTMLElement>(`[role="treeitem"][data-key="${CSS.escape(key)}"]`);

describe('WP-832 graph paths in the panes (AC1)', () => {
  it('REQ-GRM-018 AC1 every read path of the section 10 example opens in the input pane with its docs', async () => {
    const user = userEvent.setup();
    render(<GrammarPane side="from" grammar={from} label="Input grammar" refs={refs} />);
    const tree = screen.getByRole('tree', { name: 'Input grammar' });
    const used = screen.getByRole('list', { name: 'Paths this mapping reads' });
    const buttons = within(used).getAllByRole('button');
    expect(buttons.length).toBe(refs.filter((r) => r.side === 'from').length);
    for (const button of buttons) {
      await user.click(button);
      const key = button.dataset.key ?? '';
      const node = item(tree, key);
      expect(node, key).not.toBeNull();
      expect(node?.getAttribute('aria-selected')).toBe('true');
      expect(document.activeElement).toBe(node);
      const hint = screen.getByTestId('handle-hint');
      expect(hint.textContent).toContain(button.dataset.title ?? '');
    }
    await user.click(within(used).getByRole('button', { name: /BGM 1004/ }));
    const hint = screen.getByTestId('handle-hint');
    expect(hint.textContent).toContain('Document reference');
    expect(hint.textContent).toContain('Usage: required');
  });

  it('REQ-GRM-018 AC1 hovering or focusing a handle shows its docs; fields are drag handles', () => {
    render(<GrammarPane side="from" grammar={from} label="Input grammar" />);
    const tree = screen.getByRole('tree', { name: 'Input grammar' });
    const bgm = item(tree, 'BGM') as HTMLElement;
    fireEvent.mouseEnter(bgm);
    expect(screen.getByTestId('handle-hint').textContent).toContain('Document header');
    fireEvent.click(bgm);
    const field = item(tree, 'BGM#1004') as HTMLElement;
    fireEvent.focus(field);
    expect(screen.getByTestId('handle-hint').textContent).toContain('Document reference');
    expect(field.getAttribute('draggable')).toBe('true');
    const setData = vi.fn();
    fireEvent.dragStart(field, { dataTransfer: { setData, effectAllowed: '' } });
    expect(setData).toHaveBeenCalledWith(
      HANDLE_MIME,
      JSON.stringify({ side: 'from', path: 'BGM', field: '1004' }),
    );
  });

  it('REQ-GRM-018 AC1 search finds a field by id or title and reveals it', async () => {
    const user = userEvent.setup();
    render(<GrammarPane side="from" grammar={from} label="Input grammar" />);
    await user.type(
      screen.getByRole('searchbox', { name: 'Search Input grammar' }),
      'Product number',
    );
    const tree = screen.getByRole('tree', { name: 'Input grammar' });
    expect(item(tree, 'SG25/LIN#C212.7140')).not.toBeNull();
    expect(item(tree, 'BGM')).toBeNull();
  });

  it('REQ-GRM-018 flags read and target paths the grammar does not know', () => {
    const bad = graphRefs(
      graphOf(
        SECTION_10_MAPPING.replace("inn.require('BGM', '1004')", "inn.require('BGX', '1004')"),
      ),
    );
    render(<GrammarPane side="from" grammar={from} label="Input grammar" refs={bad} />);
    const flagged = screen.getByRole('list', { name: 'Paths this mapping reads' });
    expect(within(flagged).getAllByText(/not in the grammar/).length).toBe(2);
  });
});

describe('WP-832 required output markers (AC2)', () => {
  it('REQ-GRM-015 AC2 required output fields are marked until a target node writes them', () => {
    const { rerender } = render(
      <GrammarPane side="to" grammar={to} label="Output grammar" refs={[]} />,
    );
    const tree = screen.getByRole('tree', { name: 'Output grammar' });
    const header = item(tree, 'header') as HTMLElement;
    expect(header.textContent).toContain('required, not written');
    fireEvent.click(header);
    const orderNumber = item(tree, 'header#orderNumber') as HTMLElement;
    expect(orderNumber.textContent).toContain('required, not written');
    expect(item(tree, 'header#orderDate')?.textContent).not.toContain('required');

    rerender(<GrammarPane side="to" grammar={to} label="Output grammar" refs={refs} />);
    expect(item(tree, 'header#orderNumber')?.textContent).not.toContain('not written');
    expect(item(tree, 'header#orderNumber')?.dataset.required).toBe('set');
    expect(item(tree, 'header')?.textContent).not.toContain('not written');

    const partial = graphRefs(graphOf(SECTION_10_MAPPING.replace('orderNumber: po,\n', '')));
    rerender(<GrammarPane side="to" grammar={to} label="Output grammar" refs={partial} />);
    expect(item(tree, 'header#orderNumber')?.textContent).toContain('required, not written');
  });
});

describe('WP-832 qualifier filter editor (AC3)', () => {
  it('REQ-WEB-015 AC3 a filter built in the editor prints as SEG[field=value] and parses back', async () => {
    const user = userEvent.setup();
    const onApply = vi.fn();
    render(<FilterEditor grammar={from} path="SG2/NAD" onApply={onApply} />);
    await user.selectOptions(screen.getByLabelText('Field'), '3035');
    const value = screen.getByLabelText('Value');
    const codes = screen.getByRole('list', { name: 'Code meanings' });
    expect(within(codes).getAllByRole('button')).toHaveLength(3);
    await user.click(within(codes).getByRole('button', { name: /BY Buying party/ }));
    expect((value as HTMLInputElement).value).toBe('BY');
    expect(screen.getByTestId('filter-preview').textContent).toBe('SG2/NAD[3035=BY]');
    await user.click(screen.getByRole('button', { name: 'Apply filter' }));
    expect(onApply).toHaveBeenCalledWith('SG2/NAD[3035=BY]');
    expect(parseFilteredStep('NAD[3035=BY]')).toEqual({
      name: 'NAD',
      filters: [{ field: '3035', op: '=', value: 'BY' }],
    });
  });

  it('REQ-WEB-015 AC3 the editor reads an existing filter and edits it', async () => {
    const user = userEvent.setup();
    const onApply = vi.fn();
    render(<FilterEditor grammar={from} path="SG2/NAD[3035=SU]" onApply={onApply} />);
    expect((screen.getByLabelText('Field') as HTMLSelectElement).value).toBe('3035');
    const value = screen.getByLabelText('Value');
    expect((value as HTMLInputElement).value).toBe('SU');
    await user.clear(value);
    await user.type(value, 'a]b');
    expect(screen.getByTestId('filter-preview').textContent).toBe("SG2/NAD[3035='a]b']");
    await user.click(screen.getByRole('button', { name: 'Apply filter' }));
    expect(onApply).toHaveBeenCalledWith("SG2/NAD[3035='a]b']");
  });
});

describe('WP-832 filter editor follows its path', () => {
  it('REQ-WEB-015 AC3 a new path starts from its own filter and keeps its index', async () => {
    const user = userEvent.setup();
    const onApply = vi.fn();
    const { rerender } = render(
      <FilterEditor grammar={from} path="SG2/NAD[3035=SU]" onApply={onApply} />,
    );
    rerender(<FilterEditor grammar={from} path="SG2/NAD[3035=DP][2]" onApply={onApply} />);
    expect((screen.getByLabelText('Value') as HTMLInputElement).value).toBe('DP');
    await user.click(screen.getByRole('button', { name: /BY Buying party/ }));
    expect(screen.getByTestId('filter-preview').textContent).toBe('SG2/NAD[3035=BY][2]');
    rerender(<FilterEditor grammar={from} path="SG2/NAD[2][3035=BY]" onApply={onApply} />);
    expect(screen.getByRole('button', { name: 'Apply filter' })).toHaveProperty('disabled', true);
    expect(screen.getByText(/cannot be read/)).toBeTruthy();
  });
});

/** A synthetic grammar with many top-level records, to check virtualisation. */
function bigGrammar(count: number): SideGrammar {
  const records: Record<string, unknown> = {};
  const structure = [];
  for (let i = 0; i < count; i += 1) {
    const id = `R${String(i).padStart(4, '0')}`;
    records[id] = { title: `Record ${i}`, fields: [{ id: 'F1', title: 'Field one', type: 'AN' }] };
    structure.push({ record: id, max: 1 });
  }
  return side({
    ...(packGrammar as Record<string, unknown>),
    messageType: 'BIG',
    body: {
      ...ordersPack,
      messageType: 'BIG',
      structure,
      records,
    },
  });
}

describe('WP-832 keyboard, ARIA and axe (AC4)', () => {
  it('REQ-WEB-007 AC4 arrow keys move, expand and collapse; Home and End jump', async () => {
    const user = userEvent.setup();
    render(<GrammarPane side="from" grammar={from} label="Input grammar" />);
    const tree = screen.getByRole('tree', { name: 'Input grammar' });
    const items = () => within(tree).getAllByRole('treeitem');
    expect(items().filter((i) => i.tabIndex === 0)).toHaveLength(1);
    await user.tab(); // the search box
    await user.tab();
    expect(document.activeElement).toBe(item(tree, 'UNH'));
    await user.keyboard('{ArrowDown}');
    expect(document.activeElement).toBe(item(tree, 'BGM'));
    const bgm = item(tree, 'BGM') as HTMLElement;
    expect(bgm.getAttribute('aria-expanded')).toBe('false');
    await user.keyboard('{ArrowRight}');
    expect(bgm.getAttribute('aria-expanded')).toBe('true');
    expect(item(tree, 'BGM#1004')?.getAttribute('aria-level')).toBe('2');
    // A nested level counts its own siblings only.
    const fields = items().filter((i) => i.dataset.key?.startsWith('BGM#'));
    expect(fields.length).toBeGreaterThan(1);
    fields.forEach((f, i) => {
      expect(f.getAttribute('aria-setsize')).toBe(String(fields.length));
      expect(f.getAttribute('aria-posinset')).toBe(String(i + 1));
    });
    await user.keyboard('{ArrowRight}');
    expect(document.activeElement?.getAttribute('data-key')).toMatch(/^BGM#/);
    await user.keyboard('{ArrowLeft}');
    expect(document.activeElement).toBe(item(tree, 'BGM'));
    await user.keyboard('{ArrowLeft}');
    expect(bgm.getAttribute('aria-expanded')).toBe('false');
    expect(item(tree, 'BGM#1004')).toBeNull();
    await user.keyboard('{End}');
    expect(document.activeElement).toBe(item(tree, 'UNT'));
    await user.keyboard('{Home}');
    expect(document.activeElement).toBe(item(tree, 'UNH'));
    await user.keyboard('{Enter}');
    expect(item(tree, 'UNH')?.getAttribute('aria-selected')).toBe('true');
    for (const node of items()) {
      expect(nameContainsText(node.textContent ?? '', node.dataset.label ?? '')).toBe(true);
    }
  });

  it('REQ-WEB-007 AC4 the panes and the filter editor pass axe with no serious issue', async () => {
    const { container } = render(
      <main>
        <GrammarPane side="from" grammar={from} label="Input grammar" refs={refs} />
        <GrammarPane side="to" grammar={to} label="Output grammar" refs={refs} />
        <FilterEditor grammar={from} path="SG2/NAD" onApply={() => {}} />
      </main>,
    );
    const tree = screen.getByRole('tree', { name: 'Input grammar' });
    fireEvent.click(item(tree, 'BGM') as HTMLElement);
    const result = await axe.run(container, {
      runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'] },
      // happy-dom has no layout, so contrast is checked by the Playwright axe run (WP-836).
      rules: { 'color-contrast': { enabled: false } },
    });
    // The run is not vacuous: the tree rules were checked and passed.
    expect(result.passes.map((p) => p.id)).toEqual(
      expect.arrayContaining(['aria-required-children', 'aria-required-parent', 'label']),
    );
    const serious = result.violations.filter(
      (v) => v.impact === 'serious' || v.impact === 'critical',
    );
    expect(serious.map((v) => `${v.id}: ${v.nodes.map((n) => n.html).join(' | ')}`)).toEqual([]);
  });

  it('REQ-WEB-007 a long tree renders only a window of items and End still reaches the last', async () => {
    const user = userEvent.setup();
    render(<GrammarPane side="from" grammar={bigGrammar(3000)} label="Big grammar" />);
    // Plain selectors: role queries over a large DOM are slow under coverage.
    const tree = document.querySelector<HTMLElement>('[role="tree"]') as HTMLElement;
    expect(tree.querySelectorAll('[role="treeitem"]').length).toBeLessThan(120);
    const first = item(tree, 'R0000') as HTMLElement;
    expect(first.tabIndex).toBe(0);
    act(() => first.focus());
    await act(async () => {
      await user.keyboard('{End}');
    });
    const last = item(tree, 'R2999');
    expect(last).not.toBeNull();
    expect(document.activeElement).toBe(last);
    expect(last?.getAttribute('aria-posinset')).toBe('3000');
    expect(last?.getAttribute('aria-setsize')).toBe('3000');
  });
});
