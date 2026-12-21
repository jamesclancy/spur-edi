'use client';
import { cn, focusRing, Markdown } from '@spur/ui';
import { type KeyboardEvent, useEffect, useMemo, useRef, useState } from 'react';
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

const labelOf = (n: TreeNode) => `${n.id}${n.title ? ` ${n.title}` : ''}`;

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
 * close groups, Home and End jump, Enter and Space select. One item is in the tab order.
 */
export function GrammarTree({ tree, selectedKey = null, onSelect }: GrammarTreeProps) {
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());
  const [focusKey, setFocusKey] = useState<string | null>(null);
  const refs = useRef(new Map<string, HTMLLIElement>());

  useEffect(() => {
    if (!selectedKey) return;
    setExpanded((prev) => new Set([...prev, ...ancestorsOf(selectedKey)]));
    setFocusKey(selectedKey);
  }, [selectedKey]);

  useEffect(() => {
    if (selectedKey) refs.current.get(selectedKey)?.scrollIntoView?.({ block: 'nearest' });
  }, [selectedKey]);

  const visible = useMemo(() => {
    const out: { node: TreeNode; parent: string | null }[] = [];
    const walk = (nodes: readonly TreeNode[], parent: string | null) => {
      for (const node of nodes) {
        out.push({ node, parent });
        if (expanded.has(node.key)) walk(node.children, node.key);
      }
    };
    walk(tree.nodes, null);
    return out;
  }, [tree, expanded]);

  const current = focusKey && visible.some((v) => v.node.key === focusKey) ? focusKey : null;
  const tabKey = current ?? visible[0]?.node.key;

  const focus = (key: string | undefined) => {
    if (!key) return;
    setFocusKey(key);
    refs.current.get(key)?.focus();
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
    const entry = visible[at] as { node: TreeNode; parent: string | null };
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
        onSelect?.(node.key);
        break;
      default:
        handled = false;
    }
    if (handled) event.preventDefault();
  };

  const renderNode = (node: TreeNode, level: number) => {
    const open = expanded.has(node.key);
    const hasChildren = node.children.length > 0;
    const selected = node.key === selectedKey;
    return (
      <li
        key={node.key}
        ref={(el) => {
          if (el) refs.current.set(node.key, el);
          else refs.current.delete(node.key);
        }}
        role="treeitem"
        aria-label={labelOf(node)}
        aria-level={level}
        aria-expanded={hasChildren ? open : undefined}
        aria-selected={selected}
        data-key={node.key}
        tabIndex={node.key === tabKey ? 0 : -1}
        onFocus={(e) => {
          if (e.target === e.currentTarget) setFocusKey(node.key);
        }}
        className={cn('rounded', focusRing)}
      >
        {/* biome-ignore lint/a11y/noStaticElementInteractions: the treeitem handles keys; this only mirrors click. */}
        {/* biome-ignore lint/a11y/useKeyWithClickEvents: keyboard handling lives on the tree. */}
        <div
          className={cn(
            'flex flex-col gap-1 rounded px-2 py-1',
            selected && 'bg-muted outline outline-2 outline-accent',
          )}
          onClick={() => {
            if (hasChildren) toggle(node.key, !open);
            focus(node.key);
            onSelect?.(node.key);
          }}
        >
          <span className="flex flex-wrap items-baseline gap-2">
            {hasChildren && <span aria-hidden>{open ? '▾' : '▸'}</span>}
            <span className="font-mono font-semibold">{node.id}</span>
            {node.title && <span>{node.title}</span>}
            <span className="text-xs text-fg-muted">
              {node.kind} · {node.occurs}
              {node.usage ? ` · ${node.usage}` : ''}
            </span>
          </span>
          <Docs node={node} />
          <FieldList fields={node.fields} />
        </div>
        {hasChildren && open && (
          // biome-ignore lint/a11y/useSemanticElements: the WAI-ARIA tree pattern nests a group.
          <ul role="group" className="ml-4 flex flex-col gap-1">
            {node.children.map((c) => renderNode(c, level + 1))}
          </ul>
        )}
      </li>
    );
  };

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
        {tree.nodes.map((n) => renderNode(n, 1))}
      </ul>
    </div>
  );
}
