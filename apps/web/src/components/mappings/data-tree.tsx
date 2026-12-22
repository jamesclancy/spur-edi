'use client';
import { cn, focusRing, Markdown } from '@spur/ui';
import { useId, useMemo, useState } from 'react';
import type { SideGrammar } from '../../lib/mappings/docs';
import { buildDataTree, type DataNode, type TreeHint } from '../../lib/mappings/tree';

const MAX_CODES = 25;

/**
 * Grammar hint for a tree node (section 14, REQ-GRM-015 to 017): title, usage, description,
 * example, code meanings and partner notes, each documentation property with its layer.
 */
export function GrammarHint({ hint, grammar }: { hint: TreeHint; grammar: SideGrammar }) {
  const { doc } = hint;
  const label = (layer: string) => grammar.labels.get(layer) ?? layer;
  const layerOf = (key: keyof typeof doc.layers) => label(doc.layers[key] ?? doc.layer);
  return (
    <div className="flex flex-col gap-1 text-sm">
      <p>
        <span className="font-mono font-medium">{hint.heading}</span>
        {doc.title && <span> {doc.title}</span>}
      </p>
      {doc.usage && <p>Usage: {doc.usage}</p>}
      {doc.deprecated && <p>Deprecated: {doc.deprecated}</p>}
      {doc.description && <Markdown source={doc.description} />}
      {doc.example && (
        <p>
          Example: <code>{doc.example}</code>
        </p>
      )}
      {doc.codes.length > 0 && (
        <div>
          <p>Codes ({doc.codeList}):</p>
          <ul className="list-disc pl-5">
            {doc.codes.slice(0, MAX_CODES).map((c) => (
              <li key={c.code}>
                <code>{c.code}</code> {c.meaning}
              </li>
            ))}
            {doc.codes.length > MAX_CODES && <li>and {doc.codes.length - MAX_CODES} more</li>}
          </ul>
        </div>
      )}
      {doc.notes && (
        <p>
          Notes ({layerOf('notes')}): {doc.notes}
        </p>
      )}
      <p className="text-xs text-fg-muted">
        Layer: {label(doc.layer)}
        {Object.keys(doc.layers).length > 0 &&
          ` (${Object.entries(doc.layers)
            .map(([key, layer]) => `${key}: ${label(layer)}`)
            .join(', ')})`}
      </p>
    </div>
  );
}

function Node({
  node,
  onHint,
  active,
}: {
  node: DataNode;
  onHint: (node: DataNode) => void;
  active: string | null;
}) {
  return (
    <li>
      <button
        type="button"
        data-node={node.label}
        aria-current={active === node.id ? 'true' : undefined}
        onMouseEnter={() => onHint(node)}
        onFocus={() => onHint(node)}
        onClick={() => onHint(node)}
        className={cn(
          'min-h-6 rounded px-1 text-left font-mono text-xs hover:bg-muted',
          active === node.id && 'bg-muted',
          focusRing,
        )}
      >
        <span className="font-medium">{node.label}</span>
        {node.title && <span className="font-sans text-fg-muted"> {node.title}</span>}
        {node.value !== undefined && <span>: {node.value}</span>}
      </button>
      {node.children.length > 0 && (
        <ul className="ml-3 border-l border-border pl-2">
          {node.children.map((c) => (
            <Node key={c.id} node={c} onHint={onHint} active={active} />
          ))}
        </ul>
      )}
    </li>
  );
}

/**
 * A document tree with grammar field names and titles (section 14). Hovering or focusing a node
 * shows its grammar hint below the tree, so the hint works by keyboard too (REQ-WEB-007).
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
  const [active, setActive] = useState<DataNode | null>(null);
  const hintId = useId();
  return (
    <div className="flex flex-col gap-2">
      <section
        aria-label={label}
        aria-describedby={hintId}
        // biome-ignore lint/a11y/noNoninteractiveTabindex: scrollable regions must be focusable
        tabIndex={0}
        className="max-h-[50vh] overflow-auto rounded border border-border p-2"
      >
        {tree.nodes.length === 0 ? (
          <p className="text-sm">The tree is empty.</p>
        ) : (
          <ul>
            {tree.nodes.map((n) => (
              <Node key={n.id} node={n} onHint={setActive} active={active?.id ?? null} />
            ))}
          </ul>
        )}
        {tree.truncated && <p className="text-xs">The tree is cut short; it has too many nodes.</p>}
      </section>
      <div
        id={hintId}
        aria-live="polite"
        data-testid="tree-hint"
        className="rounded border border-border p-2"
      >
        {active?.hint && grammar ? (
          <GrammarHint hint={active.hint} grammar={grammar} />
        ) : (
          <p className="text-xs text-fg-muted">
            {active
              ? `The grammar does not document ${active.label}.`
              : 'Hover or focus a node to see its grammar documentation.'}
          </p>
        )}
      </div>
    </div>
  );
}
