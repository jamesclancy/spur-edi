// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { GrammarTree } from '../src/components/grammars/grammar-tree';
import { buildGrammarTree, nodeKeyForIssue, resolveLayers } from '../src/lib/grammars/tree';
import { globexOverlay, overlayGrammar, packGrammar } from './fixtures/grammars';

afterEach(cleanup);

const resolved = () => {
  const result = resolveLayers([overlayGrammar, packGrammar]);
  if (!result.ok) throw new Error(result.message);
  return result;
};

describe('grammar tree model (WP-510 AC3)', () => {
  it('REQ-GRM-002 an overlay replaces the structure whole and records by id', () => {
    const tree = buildGrammarTree(resolved());
    const ids = tree.nodes.map((n) => n.id);
    expect(ids).toEqual(['UNH', 'BGM', 'DTM', 'SG2', 'SG25', 'UNS', 'UNT']);
    const sg2 = tree.nodes.find((n) => n.id === 'SG2');
    expect(sg2?.children.map((c) => c.id)).toEqual(['NAD']);
    expect(sg2?.occurs).toBe('0..9');
    const nad = sg2?.children[0];
    expect(nad?.title).toBe('Party (Globex)');
    expect(nad?.fields.map((f) => f.id)).toEqual(['3035']);
    // BGM is untouched: it keeps the base pack's fields and documentation.
    const bgm = tree.nodes.find((n) => n.id === 'BGM');
    expect(bgm?.fields.map((f) => f.id)).toEqual(['C002', '1004', '1225', '4343']);
    expect(bgm?.fields[0]?.children.map((f) => f.id)).toEqual(['1001', '1131', '3055', '1000']);
    expect(bgm?.fields[1]).toMatchObject({ type: 'AN', length: '..35', usage: 'required' });
    expect(bgm?.fields[0]?.children[0]?.codes).toBe('edifact_1001');
  });

  it('REQ-GRM-017 each documentation note carries the layer it came from', () => {
    const tree = buildGrammarTree(resolved());
    const uns = tree.nodes.find((n) => n.id === 'UNS');
    const byKey = Object.fromEntries(
      (uns?.badges ?? []).flatMap((b) => b.keys.map((k) => [k, b.label])),
    );
    expect(byKey.notes).toBe('Overlay ORDERS_GLOBEX v2');
    expect(byKey.description).toBe('Overlay ORDERS_GLOBEX v2');
    expect(byKey.title).toBe('Base pack ORDERS_D96A v1');
    const bgm = tree.nodes.find((n) => n.id === 'BGM');
    expect(bgm?.badges).toEqual([
      expect.objectContaining({
        label: 'Base pack ORDERS_D96A v1',
        keys: ['title', 'description', 'usage', 'example'],
      }),
    ]);
    expect(tree.root.badges.find((b) => b.keys.includes('title'))?.label).toBe(
      'Overlay ORDERS_GLOBEX v2',
    );
  });

  it('REQ-GRM-004 an issue path selects its tree node, falling back to the record id', () => {
    const tree = buildGrammarTree(resolved());
    expect(nodeKeyForIssue(tree, { path: 'SG25[3]/QTY[1]', recordId: 'QTY' })).toBe(
      'structure:SG25/QTY',
    );
    expect(nodeKeyForIssue(tree, { path: null, recordId: 'BGM' })).toBe('structure:BGM');
    expect(nodeKeyForIssue(tree, { path: 'NOPE', recordId: null })).toBeNull();
  });

  it('REQ-GRM-002 a missing base reports an error instead of a tree', () => {
    const result = resolveLayers([overlayGrammar]);
    expect(result.ok).toBe(false);
  });

  it('REQ-GRM-002 the live draft body replaces the saved top layer', () => {
    const draft = { ...globexOverlay, title: 'Edited title' };
    const result = resolveLayers([overlayGrammar, packGrammar], draft);
    expect(result.ok && result.grammar.title).toBe('Edited title');
  });
});

describe('GrammarTree component (WP-510 AC3, AC4, AC8)', () => {
  it('REQ-GRM-017 overlay note shows its layer', () => {
    render(<GrammarTree tree={buildGrammarTree(resolved())} />);
    fireEvent.click(screen.getByText('UNS'));
    const details = screen.getByRole('region', { name: /^Details of UNS/ });
    expect(within(details).getByText(/notes.*Overlay ORDERS_GLOBEX v2/)).toBeTruthy();
    expect(within(details).getByText('Globex always sends S.')).toBeTruthy();
  });

  it('REQ-WEB-007 SC 2.5.3 each tree item is named by its own visible header, starting with its segment id', () => {
    render(<GrammarTree tree={buildGrammarTree(resolved())} />);
    const tree = screen.getByRole('tree');
    // Two levels: both groups open.
    for (const group of [/^SG2 Parties/, /^SG25/]) {
      screen.getByRole('treeitem', { name: group }).focus();
      fireEvent.keyDown(tree, { key: 'ArrowRight' });
    }
    const items = screen.getAllByRole('treeitem');
    expect(items.map((i) => i.getAttribute('aria-level'))).toEqual([
      '1',
      '1',
      '1',
      '1',
      '2',
      '1',
      '2',
      '2',
      '1',
      '1',
    ]);
    for (const item of items) {
      // No separate name: the accessible name is the item's own visible text, so it always
      // contains it, and no item holds another item, documentation or fields.
      expect(item.hasAttribute('aria-label')).toBe(false);
      expect(item.hasAttribute('aria-labelledby')).toBe(false);
      expect(within(item).queryAllByRole('treeitem')).toEqual([]);
      expect(within(item).queryAllByRole('listitem')).toEqual([]);
    }
    const nad = screen.getByRole('treeitem', { name: 'NAD Party (Globex) record · 1..1' });
    expect(nad.getAttribute('aria-posinset')).toBe('1');
    expect(nad.getAttribute('aria-setsize')).toBe('1');
    expect(screen.getByRole('treeitem', { name: /^QTY/ }).getAttribute('aria-posinset')).toBe('2');
    expect(screen.getByRole('treeitem', { name: /^UNS/ }).textContent).not.toContain(
      'Globex always sends S.',
    );
  });

  it('REQ-GRM-017 the selected item shows its documentation and fields beside the tree', () => {
    render(<GrammarTree tree={buildGrammarTree(resolved())} />);
    expect(screen.queryByRole('region', { name: /^Details of/ })).toBeNull();
    const bgm = screen.getByRole('treeitem', { name: /^BGM/ });
    bgm.focus();
    fireEvent.keyDown(screen.getByRole('tree'), { key: 'Enter' });
    expect(bgm.getAttribute('aria-selected')).toBe('true');
    const details = screen.getByRole('region', { name: /^Details of BGM/ });
    expect(within(details).getByText('C002')).toBeTruthy();
    expect(within(details).getByText('1001')).toBeTruthy();
    expect(within(details).getAllByText(/Base pack ORDERS_D96A v1/).length).toBeGreaterThan(0);
  });

  it('REQ-GRM-015 a <script> or javascript: link in a description is not executed or linked', () => {
    const { container } = render(<GrammarTree tree={buildGrammarTree(resolved())} />);
    fireEvent.click(screen.getByText('UNS'));
    expect(container.querySelector('script')).toBeNull();
    for (const a of container.querySelectorAll('a')) {
      expect(a.getAttribute('href')).toMatch(/^(https?:|mailto:)/);
    }
    expect(container.textContent).toContain('<script>');
    expect((window as unknown as { __pwned?: number }).__pwned).toBeUndefined();
  });

  it('REQ-WEB-007 the tree is navigable by keyboard', () => {
    render(<GrammarTree tree={buildGrammarTree(resolved())} />);
    const tree = screen.getByRole('tree');
    const items = () => screen.getAllByRole('treeitem');
    const first = items()[0] as HTMLElement;
    expect(first.tabIndex).toBe(0);
    expect(items().filter((i) => i.tabIndex === 0)).toHaveLength(1);
    first.focus();
    fireEvent.keyDown(tree, { key: 'ArrowDown' });
    expect(document.activeElement).toBe(screen.getByRole('treeitem', { name: /^BGM/ }));
    fireEvent.keyDown(tree, { key: 'End' });
    expect(document.activeElement).toBe(screen.getByRole('treeitem', { name: /^UNT/ }));
    fireEvent.keyDown(tree, { key: 'Home' });
    expect(document.activeElement).toBe(screen.getByRole('treeitem', { name: /^UNH/ }));
    // Groups open with ArrowRight and close with ArrowLeft.
    const sg2 = screen.getByRole('treeitem', { name: /^SG2 Parties/ });
    sg2.focus();
    expect(sg2.getAttribute('aria-expanded')).toBe('false');
    fireEvent.keyDown(tree, { key: 'ArrowRight' });
    expect(sg2.getAttribute('aria-expanded')).toBe('true');
    fireEvent.keyDown(tree, { key: 'ArrowRight' });
    expect(document.activeElement).toBe(screen.getByRole('treeitem', { name: /^NAD/ }));
    fireEvent.keyDown(tree, { key: 'ArrowLeft' });
    expect(document.activeElement).toBe(sg2);
    fireEvent.keyDown(tree, { key: 'ArrowLeft' });
    expect(sg2.getAttribute('aria-expanded')).toBe('false');
  });

  it('REQ-GRM-004 a selected node is expanded into view and highlighted', () => {
    render(<GrammarTree tree={buildGrammarTree(resolved())} selectedKey="structure:SG25/QTY" />);
    const qty = screen.getByRole('treeitem', { name: /^QTY/ });
    expect(qty.getAttribute('aria-selected')).toBe('true');
  });
});
