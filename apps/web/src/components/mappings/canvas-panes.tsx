'use client';
import { cn, focusRing } from '@spur/ui';
import { type KeyboardEvent, type ReactNode, type RefObject, useEffect, useState } from 'react';
import type { SideGrammar } from '../../lib/mappings/docs';
import type { GraphRef, HandleNode } from '../../lib/mappings/handles';
import type { Side } from '../../lib/mappings/literals';
import { GrammarPane } from './grammar-pane';

/**
 * Where the panes go for the width the canvas area has (WP-854 AC1, AC8): beside the canvas (input
 * left, output right) when there is room for all three, below it side by side when there is room
 * for two, and stacked and closed when there is room for one.
 */
export type PaneLayout = 'beside' | 'below' | 'narrow';

/** Widths (px) of the canvas area at which the panes fit beside, or below side by side. */
export const BESIDE_MIN = 1100;
export const BELOW_MIN = 480;

export const paneLayout = (width: number): PaneLayout =>
  width === 0 || width >= BESIDE_MIN ? 'beside' : width >= BELOW_MIN ? 'below' : 'narrow';

/**
 * The pane layout for the element `ref` holds, following its width. Without layout (width 0, as
 * on the server and in tests without layout) the panes go beside the canvas.
 */
export function usePaneLayout(ref: RefObject<HTMLElement | null>): PaneLayout {
  const [layout, setLayout] = useState<PaneLayout>('beside');
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const measure = () => setLayout(paneLayout(el.getBoundingClientRect().width));
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [ref]);
  return layout;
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
  /** The panes start closed when only one column fits (WP-854 AC8). */
  narrow: boolean;
}

/**
 * A grammar pane beside the canvas (WP-854, section 14 "three panes"): WP-832's tree in a
 * disclosure that starts open, or closed when the canvas area has room for one column only. Fields drag onto the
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
  narrow,
}: CanvasPaneProps) {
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
