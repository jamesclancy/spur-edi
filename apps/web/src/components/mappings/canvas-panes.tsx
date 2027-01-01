'use client';
import { cn, focusRing } from '@spur/ui';
import { type KeyboardEvent, type ReactNode, useEffect, useState } from 'react';
import type { SideGrammar } from '../../lib/mappings/docs';
import type { GraphRef, HandleNode } from '../../lib/mappings/handles';
import type { Side } from '../../lib/mappings/literals';
import { GrammarPane } from './grammar-pane';

/** Below this width the panes start closed, so the canvas keeps the screen (WP-854 AC8). */
export const NARROW_SCREEN = '(max-width: 1023px)';

/** Whether the screen is narrow; false before layout and on the server. */
function useNarrow(): boolean {
  const [narrow, setNarrow] = useState(false);
  useEffect(() => {
    const query = globalThis.matchMedia?.(NARROW_SCREEN);
    if (!query) return;
    setNarrow(query.matches);
    const onChange = (e: MediaQueryListEvent) => setNarrow(e.matches);
    query.addEventListener?.('change', onChange);
    return () => query.removeEventListener?.('change', onChange);
  }, []);
  return narrow;
}

export interface CanvasPaneProps {
  side: Side;
  grammar: SideGrammar | undefined;
  label: string;
  refs: readonly GraphRef[];
  /** False for a read-only canvas: no drag handles, drop targets or map command (REQ-WEB-004). */
  editable: boolean;
  onSelect?: (node: HandleNode) => void;
  onDropHandle?: (node: HandleNode, raw: string, target: HTMLElement) => void;
  /** M on a tree item: the canvas's map command, with the item to return focus to. */
  onMap?: (from: HTMLElement) => void;
  /** Shown below the tree, inside the disclosure (the input side's filter editor). */
  children?: ReactNode;
}

/**
 * A grammar pane beside the canvas (WP-854, section 14 "three panes"): WP-832's tree in a
 * disclosure that starts open on wide screens and closed on narrow ones. Fields drag onto the
 * canvas, or onto the output pane, when the canvas is editable; M on a tree item maps the fields
 * chosen in the two panes, the keyboard path that needs no drag (REQ-WEB-007, WCAG 2.5.7).
 */
export function CanvasPane({
  side,
  grammar,
  label,
  refs,
  editable,
  onSelect,
  onDropHandle,
  onMap,
  children,
}: CanvasPaneProps) {
  const narrow = useNarrow();
  const [toggled, setToggled] = useState<{ narrow: boolean; open: boolean } | null>(null);
  // A toggle holds until the screen changes between narrow and wide.
  const open = toggled && toggled.narrow === narrow ? toggled.open : !narrow;

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!editable || !onMap) return;
    if (event.key !== 'm' && event.key !== 'M') return;
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    const target = event.target as HTMLElement;
    if (target.getAttribute('role') !== 'treeitem') return;
    event.preventDefault();
    onMap(target);
  };

  return (
    <details
      open={open}
      onToggle={(e) => {
        const now = e.currentTarget.open;
        if (now !== open) setToggled({ narrow, open: now });
      }}
      className="min-w-0 rounded-md border border-border p-2"
    >
      <summary className={cn('cursor-pointer rounded font-semibold', focusRing)}>{label}</summary>
      {/* biome-ignore lint/a11y/noStaticElementInteractions: M bubbles here from the focused tree item */}
      <div onKeyDown={onKeyDown} className="mt-2">
        <GrammarPane
          side={side}
          grammar={grammar}
          label={label}
          refs={refs}
          heading={false}
          draggable={editable}
          {...(onSelect ? { onSelect } : {})}
          {...(editable && onDropHandle ? { onDropHandle } : {})}
        />
      </div>
      {children}
    </details>
  );
}
