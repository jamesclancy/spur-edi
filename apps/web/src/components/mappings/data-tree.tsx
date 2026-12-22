'use client';
import { cn, focusRing } from '@spur/ui';
import { useMemo } from 'react';
import type { SideGrammar } from '../../lib/mappings/docs';
import { buildDataTree, type DataNode } from '../../lib/mappings/tree';

function Node({ node }: { node: DataNode }) {
  return (
    <li>
      <button
        type="button"
        data-node={node.label}
        className={cn('min-h-6 rounded px-1 text-left font-mono text-xs hover:bg-muted', focusRing)}
      >
        <span className="font-medium">{node.label}</span>
        {node.title && <span className="font-sans text-fg-muted"> {node.title}</span>}
        {node.value !== undefined && <span>: {node.value}</span>}
      </button>
      {node.children.length > 0 && (
        <ul className="ml-3 border-l border-border pl-2">
          {node.children.map((c) => (
            <Node key={c.id} node={c} />
          ))}
        </ul>
      )}
    </li>
  );
}

/**
 * A document tree with grammar field names and titles (section 14), for the studio's input and
 * output panes. Each node is focusable, so the tree is usable by keyboard (REQ-WEB-007).
 */
export function DataTreeView({
  value,
  grammar,
  label,
}: {
  value: unknown;
  grammar: SideGrammar | undefined;
  label: string;
}) {
  const tree = useMemo(() => buildDataTree(value, grammar), [value, grammar]);
  return (
    <section
      aria-label={label}
      // biome-ignore lint/a11y/noNoninteractiveTabindex: scrollable regions must be focusable
      tabIndex={0}
      className="max-h-[50vh] overflow-auto rounded border border-border p-2"
    >
      {tree.nodes.length === 0 ? (
        <p className="text-sm">The tree is empty.</p>
      ) : (
        <ul>
          {tree.nodes.map((n) => (
            <Node key={n.id} node={n} />
          ))}
        </ul>
      )}
      {tree.truncated && <p className="text-xs">The tree is cut short; it has too many nodes.</p>}
    </section>
  );
}
