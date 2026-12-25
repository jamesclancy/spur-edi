'use client';
import { cn, focusRing, Markdown } from '@spur/ui';
import { type KeyboardEvent, useEffect, useId, useMemo, useRef, useState } from 'react';
import type { DocBadge, GrammarTreeModel, TreeField, TreeNode } from '../../lib/grammars/tree';

/** Badges naming the layer each documentation property came from (REQ-GRM-017). */
function Badges({ badges }: { badges: readonly DocBadge[] }) {
  if (badges.length === 0) return null;
  return (
    <span className="flex flex-wrap gap-1">
      {badges.map((b) => (
        <span
          key={b.layer}
          className="rounded border border-border bg-muted px-1.5 text-xs text-fg"
        >{`${b.keys.join(', ')} · ${b.label}`}</span>
      ))}
    </span>
  );
}

function Docs({ node }: { node: Omit<TreeField, 'children'> | TreeNode }) {
  return (
    <>
      {node.description !== undefined && <Markdown source={node.description} className="text-sm" />}
      {node.example !== undefined && (
        <p className="text-xs">
          Example: <code>{node.example}</code>
        </p>
      )}
      {node.notes !== undefined && <p className="text-xs">{node.notes}</p>}
      {node.deprecated !== undefined && <p className="text-xs">Deprecated: {node.deprecated}</p>}
      <Badges badges={node.badges} />
    </>
  );
}

function FieldList({ fields }: { fields: readonly TreeField[] }) {
  if (fields.length === 0) return null;
  return (
    <ul className="mt-1 flex flex-col gap-1 border-l border-border pl-3">
      {fields.map((f) => (
        <li key={f.key} className="text-sm">
          <span className="font-mono font-medium">{f.id}</span>
          {f.title && <span> {f.title}</span>}
          <span className="text-fg-muted">
            {[f.type, f.length, f.codes && `codes ${f.codes}`, f.usage]
              .filter(Boolean)
              .map((part) => ` · ${part}`)}
          </span>
          <Docs node={f} />
          <FieldList fields={f.children} />
        </li>
      ))}
    </ul>
  );
}

/** A visible item of the flat tree, with its place among its siblings. */
interface Visible {
  node: TreeNode;
  parent: string | null;
  level: number;
  posinset: number;
  setsize: number;
}

function ancestorsOf(key: string): string[] {
  const parts = key.slice('structure:'.length).split('/');
  return parts.slice(0, -1).map((_, i) => `structure:${parts.slice(0, i + 1).join('/')}`);
}

export interface GrammarTreeProps {
  tree: GrammarTreeModel;
  selectedKey?: string | null;
  onSelect?: (key: string) => void;
}

/**
 * The resolved grammar as a collapsible WAI-ARIA tree (REQ-WEB-007): Arrow keys move and open or
 * close groups, Home and End jump, Enter and Space select. One item is in the tab order. The
 * selected item's documentation and fields show in the details panel below the tree.
 */
export function GrammarTree({ tree, selectedKey = null, onSelect }: GrammarTreeProps) {
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());
  const [focusKey, setFocusKey] = useState<string | null>(null);
  // The selected item, shown in the details panel; follows `selectedKey` when the parent sets it.
  const [picked, setPicked] = useState<string | null>(selectedKey);
  const refs = useRef(new Map<string, HTMLLIElement>());
  const detailsId = useId();

  useEffect(() => {
    if (!selectedKey) return;
    setExpanded((prev) => new Set([...prev, ...ancestorsOf(selectedKey)]));
    setFocusKey(selectedKey);
    setPicked(selectedKey);
  }, [selectedKey]);

  useEffect(() => {
    if (selectedKey) refs.current.get(selectedKey)?.scrollIntoView?.({ block: 'nearest' });
  }, [selectedKey]);

  const visible = useMemo(() => {
    const out: Visible[] = [];
    const walk = (nodes: readonly TreeNode[], parent: string | null, level: number) => {
      nodes.forEach((node, i) => {
        out.push({ node, parent, level, posinset: i + 1, setsize: nodes.length });
        if (expanded.has(node.key)) walk(node.children, node.key, level + 1);
      });
    };
    walk(tree.nodes, null, 1);
    return out;
  }, [tree, expanded]);

  const current = focusKey && visible.some((v) => v.node.key === focusKey) ? focusKey : null;
  const tabKey = current ?? visible[0]?.node.key;

  const focus = (key: string | undefined) => {
    if (!key) return;
    setFocusKey(key);
    refs.current.get(key)?.focus();
  };
  const select = (key: string) => {
    setPicked(key);
    onSelect?.(key);
  };
  const toggle = (key: string, open: boolean) =>
    setExpanded((prev) => {
      const next = new Set(prev);
      if (open) next.add(key);
      else next.delete(key);
      return next;
    });

  const onKeyDown = (event: KeyboardEvent<HTMLUListElement>) => {
    const active = (document.activeElement as HTMLElement | null)?.dataset.key;
    const at = visible.findIndex((v) => v.node.key === active);
    if (at < 0) return;
    const entry = visible[at] as Visible;
    const { node } = entry;
    const hasChildren = node.children.length > 0;
    let handled = true;
    switch (event.key) {
      case 'ArrowDown':
        focus(visible[at + 1]?.node.key);
        break;
      case 'ArrowUp':
        focus(visible[at - 1]?.node.key);
        break;
      case 'Home':
        focus(visible[0]?.node.key);
        break;
      case 'End':
        focus(visible.at(-1)?.node.key);
        break;
      case 'ArrowRight':
        if (hasChildren && !expanded.has(node.key)) toggle(node.key, true);
        else if (hasChildren) focus(node.children[0]?.key);
        break;
      case 'ArrowLeft':
        if (hasChildren && expanded.has(node.key)) toggle(node.key, false);
        else if (entry.parent) focus(entry.parent);
        break;
      case 'Enter':
      case ' ':
        if (hasChildren) toggle(node.key, !expanded.has(node.key));
        select(node.key);
        break;
      default:
        handled = false;
    }
    if (handled) event.preventDefault();
  };

  const renderItem = ({ node, level, posinset, setsize }: Visible) => {
    const open = expanded.has(node.key);
    const hasChildren = node.children.length > 0;
    const selected = node.key === picked;
    // SC 2.5.3 Label in Name (WP-540): an item holds only its header line and takes its name from
    // that content, so the name is exactly what is visible and starts with the segment id. The
    // items are flat, their nesting given by aria-level, aria-posinset and aria-setsize, so an
    // open group does not hold its children's text; documentation and fields are in the details.
    return (
      // biome-ignore lint/a11y/useKeyWithClickEvents: keyboard handling lives on the tree.
      <li
        key={node.key}
        ref={(el) => {
          if (el) refs.current.set(node.key, el);
          else refs.current.delete(node.key);
        }}
        role="treeitem"
        aria-level={level}
        aria-posinset={posinset}
        aria-setsize={setsize}
        aria-expanded={hasChildren ? open : undefined}
        aria-selected={selected}
        aria-controls={selected ? detailsId : undefined}
        data-key={node.key}
        tabIndex={node.key === tabKey ? 0 : -1}
        onFocus={(e) => {
          if (e.target === e.currentTarget) setFocusKey(node.key);
        }}
        onClick={() => {
          if (hasChildren) toggle(node.key, !open);
          focus(node.key);
          select(node.key);
        }}
        style={{ marginInlineStart: `${(level - 1) * 1}rem` }}
        className={cn(
          'flex cursor-pointer flex-wrap items-baseline gap-2 rounded px-2 py-1',
          focusRing,
          selected && 'bg-muted outline outline-2 outline-accent',
        )}
      >
        {hasChildren && <span aria-hidden>{open ? '▾' : '▸'}</span>}
        <span className="font-mono font-semibold">{node.id}</span>
        {node.title && <span>{node.title}</span>}
        <span className="text-xs text-fg-muted">
          {node.kind} · {node.occurs}
          {node.usage ? ` · ${node.usage}` : ''}
        </span>
      </li>
    );
  };

  const details = picked ? tree.index.get(picked) : undefined;

  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-col gap-1">
        <p className="font-semibold">
          {tree.root.title ?? tree.root.messageType}{' '}
          <span className="text-sm text-fg-muted">
            {tree.root.messageType} v{tree.root.version}
          </span>
        </p>
        {tree.root.description !== undefined && (
          <Markdown source={tree.root.description} className="text-sm" />
        )}
        <Badges badges={tree.root.badges} />
      </div>
      <ul
        // biome-ignore lint/a11y/noNoninteractiveElementToInteractiveRole: the WAI-ARIA tree pattern.
        role="tree"
        aria-label="Grammar structure"
        onKeyDown={onKeyDown}
        className="flex flex-col gap-1"
      >
        {visible.map(renderItem)}
      </ul>
      {details ? (
        <section
          id={detailsId}
          aria-labelledby={`${detailsId}-h`}
          className="flex flex-col gap-1 rounded border border-border p-2"
        >
          <h3 id={`${detailsId}-h`} className="font-semibold">
            Details of <span className="font-mono">{details.id}</span>
            {details.title ? ` ${details.title}` : ''}
          </h3>
          <Docs node={details} />
          <FieldList fields={details.fields} />
        </section>
      ) : (
        <p id={detailsId} className="text-sm text-fg-muted">
          Select an item to see its documentation and fields.
        </p>
      )}
    </div>
  );
}
