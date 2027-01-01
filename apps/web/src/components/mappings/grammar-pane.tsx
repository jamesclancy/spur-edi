'use client';
import { cn, focusRing, Input } from '@spur/ui';
import {
  type DragEvent,
  type KeyboardEvent,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import type { SideGrammar } from '../../lib/mappings/docs';
import {
  allHandles,
  type GraphRef,
  HANDLE_MIME,
  type HandleData,
  type HandleNode,
  handleByKey,
  handleChildren,
  requiredMarkers,
  resolveRef,
} from '../../lib/mappings/handles';
import type { Side } from '../../lib/mappings/literals';
import { GrammarHint } from './data-tree';

/** Fixed row height (px), so only the rows in view are rendered (virtualised long trees). */
const ROW = 28;
const OVERSCAN = 10;
/** The viewport assumed before layout (and in tests, which have none): the pane's max height. */
const DEFAULT_VIEWPORT = 448;
const MAX_MATCHES = 500;

interface Row {
  node: HandleNode;
  level: number;
  posinset: number;
  setsize: number;
}

const matches = (n: HandleNode, q: string) =>
  n.label.toLowerCase().includes(q) || (n.title?.toLowerCase().includes(q) ?? false);

export interface GrammarPaneProps {
  side: Side;
  grammar: SideGrammar | undefined;
  /** The tree's accessible name, also shown as the pane heading. */
  label: string;
  /** The mapping graph's references, for required markers and the used-paths list. */
  refs?: readonly GraphRef[];
  /** Called when the user selects a node (Enter, Space or click). */
  onSelect?: (node: HandleNode) => void;
  /** Whether nodes are drag handles (default true); false for a read-only canvas (WP-854). */
  draggable?: boolean;
  /** Whether the pane shows its label as a heading (default true); off when a disclosure names it. */
  heading?: boolean;
  /**
   * Makes the output side's fields drop targets (WP-854): called with the field and the raw
   * `HANDLE_MIME` data of a handle dropped on it.
   */
  onDropHandle?: (node: HandleNode, raw: string, target: HTMLElement) => void;
}

/**
 * An input or output grammar as a WAI-ARIA tree of drag handles (WP-832, REQ-WEB-015): lazy
 * expansion, search, documentation on hover and focus, required markers on the output side,
 * and the paths the mapping uses, each one revealing its node. Arrow keys move and open or
 * close, Home and End jump, Enter and Space select (REQ-WEB-007). Only the rows in view are
 * rendered, with their place given by aria-level, aria-posinset and aria-setsize.
 */
export function GrammarPane({
  side,
  grammar,
  label,
  refs,
  onSelect,
  draggable = true,
  heading = true,
  onDropHandle,
}: GrammarPaneProps) {
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());
  const [focusKey, setFocusKey] = useState<string | null>(null);
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [hintKey, setHintKey] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  const [scrollTop, setScrollTop] = useState(0);
  const [viewport, setViewport] = useState(DEFAULT_VIEWPORT);
  const pendingFocus = useRef(false);
  const scroller = useRef<HTMLDivElement>(null);
  const items = useRef(new Map<string, HTMLLIElement>());
  const hintId = useId();
  const usedId = useId();

  // Children are computed when first expanded and kept per grammar (lazy expansion); `known`
  // holds every node listed so far, so a hint never needs the whole grammar indexed.
  const cache = useMemo(() => {
    void grammar;
    return {
      children: new Map<string | null, HandleNode[]>(),
      known: new Map<string, HandleNode>(),
    };
  }, [grammar]);
  const childrenOf = (node: HandleNode | null): HandleNode[] => {
    if (!grammar) return [];
    const key = node?.key ?? null;
    let hit = cache.children.get(key);
    if (!hit) {
      hit = handleChildren(grammar, side, node);
      cache.children.set(key, hit);
      for (const n of hit) cache.known.set(n.key, n);
    }
    return hit;
  };

  const q = query.trim().toLowerCase();
  const rows = useMemo((): Row[] => {
    if (!grammar) return [];
    // Search shows the matches and their ancestors, in tree order, all open.
    let keep: Set<string> | null = null;
    if (q) {
      keep = new Set<string>();
      for (const n of allHandles(grammar, side)) {
        if (keep.size >= MAX_MATCHES || !matches(n, q)) continue;
        for (
          let a = n as HandleNode | undefined;
          a;
          a = handleByKey(grammar, side, a.parent ?? '')
        ) {
          keep.add(a.key);
        }
      }
    }
    const out: Row[] = [];
    const walk = (parent: HandleNode | null, level: number) => {
      const kids = childrenOf(parent).filter((c) => !keep || keep.has(c.key));
      kids.forEach((node, i) => {
        out.push({ node, level, posinset: i + 1, setsize: kids.length });
        if (keep || (node.hasChildren && expanded.has(node.key))) walk(node, level + 1);
      });
    };
    walk(null, 1);
    return out;
  }, [grammar, side, expanded, q, cache]);

  const markers = useMemo(
    () => (side === 'to' && grammar ? requiredMarkers(grammar, refs ?? []) : new Map()),
    [side, grammar, refs],
  );
  const used = useMemo(
    () =>
      (refs ?? [])
        .filter((r) => r.side === side)
        .map((ref) => ({ ref, node: grammar ? resolveRef(grammar, ref) : null })),
    [refs, side, grammar],
  );

  useLayoutEffect(() => {
    const h = scroller.current?.clientHeight;
    if (h) setViewport(h);
  }, []);

  const indexOfKey = (key: string | null) => (key ? rows.findIndex((r) => r.node.key === key) : -1);
  const start = Math.max(0, Math.floor(scrollTop / ROW) - OVERSCAN);
  const end = Math.min(
    rows.length,
    Math.floor(scrollTop / ROW) + Math.ceil(viewport / ROW) + OVERSCAN,
  );
  const windowRows = rows.slice(start, end);
  const focusAt = indexOfKey(focusKey);
  const tabKey = focusAt >= start && focusAt < end ? focusKey : (windowRows[0]?.node.key ?? null);

  /** Scrolls row `i` into view (state first: the window must include it before focus). */
  const reveal = (i: number) => {
    const top = i * ROW;
    let next = scrollTop;
    if (top < scrollTop) next = top;
    else if (top + ROW > scrollTop + viewport) next = top + ROW - viewport;
    if (next !== scrollTop) {
      setScrollTop(next);
      if (scroller.current) scroller.current.scrollTop = next;
    }
  };

  /** Focuses `key` once its row is rendered (the effects below scroll it into view first). */
  const focus = (key: string | undefined) => {
    if (!key) return;
    pendingFocus.current = true;
    setFocusKey(key);
    setHintKey(key);
  };

  useEffect(() => {
    if (!pendingFocus.current || !focusKey) return;
    const el = items.current.get(focusKey);
    if (el) {
      pendingFocus.current = false;
      el.focus();
    }
  });

  const toggle = (key: string, open: boolean) =>
    setExpanded((prev) => {
      const next = new Set(prev);
      if (open) next.add(key);
      else next.delete(key);
      return next;
    });

  const select = (node: HandleNode) => {
    setSelectedKey(node.key);
    onSelect?.(node);
  };

  /** Opens every ancestor of `node`, clears the search and focuses it (used-paths list). */
  const revealNode = (node: HandleNode) => {
    if (!grammar) return;
    const open: string[] = [];
    for (let p = node.parent; p; p = handleByKey(grammar, side, p)?.parent ?? null) open.push(p);
    setQuery('');
    setExpanded((prev) => new Set([...prev, ...open]));
    setSelectedKey(node.key);
    focus(node.key);
  };

  // A row to focus exists only once the rows are computed: scroll it into the window first.
  useEffect(() => {
    if (!pendingFocus.current) return;
    const i = indexOfKey(focusKey);
    if (i >= 0) reveal(i);
  }, [rows, focusKey]);

  const onKeyDown = (event: KeyboardEvent<HTMLUListElement>) => {
    const key = (document.activeElement as HTMLElement | null)?.dataset.key;
    const at = indexOfKey(key ?? null);
    if (at < 0) return;
    const row = rows[at] as Row;
    const { node } = row;
    const open = q !== '' || expanded.has(node.key);
    let handled = true;
    switch (event.key) {
      case 'ArrowDown':
        focus(rows[at + 1]?.node.key);
        break;
      case 'ArrowUp':
        focus(rows[at - 1]?.node.key);
        break;
      case 'Home':
        focus(rows[0]?.node.key);
        break;
      case 'End':
        focus(rows.at(-1)?.node.key);
        break;
      case 'ArrowRight':
        if (node.hasChildren && !open) toggle(node.key, true);
        else if (node.hasChildren) focus(rows[at + 1]?.node.key);
        break;
      case 'ArrowLeft':
        if (node.hasChildren && open && q === '') toggle(node.key, false);
        else if (node.parent) focus(node.parent);
        break;
      case 'Enter':
      case ' ':
        if (node.hasChildren && q === '') toggle(node.key, !open);
        select(node);
        break;
      default:
        handled = false;
    }
    if (handled) event.preventDefault();
  };

  const onDragStart = (event: DragEvent<HTMLLIElement>, node: HandleNode) => {
    const data: HandleData = {
      side,
      path: node.path,
      ...(node.field === undefined ? {} : { field: node.field }),
    };
    event.dataTransfer.setData(HANDLE_MIME, JSON.stringify(data));
    event.dataTransfer.effectAllowed = 'link';
  };

  const hintNode = hintKey ? cache.known.get(hintKey) : undefined;

  if (!grammar) {
    return (
      <section aria-label={label} className="text-sm">
        <p>The grammar for this side is not loaded.</p>
      </section>
    );
  }

  return (
    <section aria-label={`${label} pane`} className="flex flex-col gap-2 text-sm">
      {heading && <h3 className="font-semibold">{label}</h3>}
      <Input
        type="search"
        aria-label={`Search ${label}`}
        placeholder="Search fields and titles"
        value={query}
        onChange={(e) => {
          setQuery(e.target.value);
          setScrollTop(0);
          if (scroller.current) scroller.current.scrollTop = 0;
        }}
      />
      <div
        ref={scroller}
        onScroll={(e) => setScrollTop(e.currentTarget.scrollTop)}
        className="max-h-[28rem] overflow-auto rounded border border-border"
      >
        {rows.length === 0 ? (
          <p className="p-2">
            {q ? 'Nothing matches the search.' : 'The grammar has no structure.'}
          </p>
        ) : (
          <ul
            // biome-ignore lint/a11y/noNoninteractiveElementToInteractiveRole: the WAI-ARIA tree pattern.
            role="tree"
            aria-label={label}
            onKeyDown={onKeyDown}
            style={{ paddingTop: start * ROW, paddingBottom: (rows.length - end) * ROW }}
          >
            {windowRows.map(({ node, level, posinset, setsize }) => {
              const open = node.hasChildren && (q !== '' || expanded.has(node.key));
              const marker = markers.get(node.key);
              const accepts = onDropHandle !== undefined && side === 'to' && node.kind === 'field';
              return (
                // biome-ignore lint/a11y/useKeyWithClickEvents: keyboard handling lives on the tree.
                <li
                  key={node.key}
                  ref={(el) => {
                    if (el) items.current.set(node.key, el);
                    else items.current.delete(node.key);
                  }}
                  role="treeitem"
                  aria-level={level}
                  aria-posinset={posinset}
                  aria-setsize={setsize}
                  aria-expanded={node.hasChildren ? open : undefined}
                  aria-selected={node.key === selectedKey}
                  aria-describedby={node.key === hintKey ? hintId : undefined}
                  data-key={node.key}
                  data-label={node.label}
                  data-required={marker}
                  tabIndex={node.key === tabKey ? 0 : -1}
                  draggable={draggable}
                  data-drop-target={accepts || undefined}
                  {...(draggable
                    ? { onDragStart: (e: DragEvent<HTMLLIElement>) => onDragStart(e, node) }
                    : {})}
                  {...(accepts
                    ? {
                        onDragOver: (e: DragEvent<HTMLLIElement>) => {
                          if (!Array.from(e.dataTransfer.types).includes(HANDLE_MIME)) return;
                          e.preventDefault();
                          e.dataTransfer.dropEffect = 'link';
                        },
                        onDrop: (e: DragEvent<HTMLLIElement>) => {
                          e.preventDefault();
                          onDropHandle?.(
                            node,
                            e.dataTransfer.getData(HANDLE_MIME),
                            e.currentTarget,
                          );
                        },
                      }
                    : {})}
                  onMouseEnter={() => setHintKey(node.key)}
                  onFocus={(e) => {
                    if (e.target !== e.currentTarget) return;
                    setFocusKey(node.key);
                    setHintKey(node.key);
                  }}
                  onClick={() => {
                    if (node.hasChildren && q === '') toggle(node.key, !open);
                    focus(node.key);
                    select(node);
                  }}
                  style={{ height: ROW, paddingInlineStart: `${(level - 1) * 1 + 0.5}rem` }}
                  className={cn(
                    'flex items-center gap-2 overflow-hidden whitespace-nowrap rounded pr-2',
                    focusRing,
                    draggable && 'cursor-grab',
                    node.key === selectedKey && 'bg-muted',
                  )}
                >
                  {node.hasChildren && <span aria-hidden>{open ? '▾' : '▸'}</span>}
                  <span className={cn('font-mono', node.kind === 'field' ? '' : 'font-semibold')}>
                    {node.label}
                  </span>
                  {node.title && <span className="truncate text-fg-muted"> {node.title}</span>}
                  {marker === 'missing' && (
                    <span className="rounded border border-border px-1 text-xs font-medium">
                      {' '}
                      required, not written
                    </span>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </div>
      <div id={hintId} data-testid="handle-hint" className="rounded border border-border p-2">
        {hintNode ? (
          <GrammarHint hint={hintNode.hint} grammar={grammar} />
        ) : (
          <p className="text-xs text-fg-muted">
            Hover or focus a node to see its grammar documentation.
          </p>
        )}
      </div>
      {refs && (
        <div className="flex flex-col gap-1">
          <h4 id={usedId} className="font-medium">
            {side === 'from' ? 'Paths this mapping reads' : 'Paths this mapping writes'}
          </h4>
          {used.length === 0 ? (
            <p className="text-xs text-fg-muted">None yet.</p>
          ) : (
            <ul aria-labelledby={usedId} className="flex flex-col gap-1">
              {used.map(({ ref, node }, i) => {
                const name = `${ref.text}${ref.field ? ` ${ref.field}` : ''}`;
                return (
                  <li key={i}>
                    {node ? (
                      <button
                        type="button"
                        data-key={node.key}
                        data-title={node.title ?? ''}
                        onClick={() => revealNode(node)}
                        className={cn('rounded px-1 text-left hover:bg-muted', focusRing)}
                      >
                        <span className="font-mono">{name}</span>
                        <span className="text-fg-muted">
                          {' '}
                          · step {ref.step}
                          {node.title ? ` · ${node.title}` : ''}
                        </span>
                      </button>
                    ) : (
                      <span className="px-1">
                        <span className="font-mono">{name}</span> · step {ref.step} · not in the
                        grammar
                      </span>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      )}
    </section>
  );
}
