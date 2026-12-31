'use client';
import type { MappingGraph, StepPath } from '@spur/mapping-graph';
import { type PointerEvent, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Canvas } from '../../lib/mappings/canvas';
import {
  blockedMessage,
  cancelMessage,
  missedMessage,
  overMessage,
  parseAt,
  refusedMessage,
  type StepMoves,
  startMessage,
  stepMoves,
  targetIndex,
} from '../../lib/mappings/canvas-moves';

/** Where a drag started: focus follows the moved step there (WCAG 2.4.3). */
export type DragOrigin = 'canvas' | 'list';

/** How a node or row shows while a step is dragged. */
export type DropState = 'source' | 'allowed' | 'over' | 'refused' | 'refused-over' | 'dim';

interface Drag {
  moves: StepMoves;
  origin: DragOrigin;
  /** Set once the pointer has moved far enough: a press without a move is a click. */
  active: boolean;
  /** The place under the pointer, if it is a place of the step's body other than its own. */
  over: number | null;
  x: number;
  y: number;
}

/** How far, in CSS pixels, the pointer moves before a press becomes a drag. */
const SLOP = 4;

/** The place a pointer event's target stands for: the nearest element with `data-drop-at`. */
const placeOf = (target: EventTarget | null): StepPath | null =>
  target instanceof Element
    ? parseAt(target.closest('[data-drop-at]')?.getAttribute('data-drop-at'))
    : null;

export interface StepDrag {
  /** Starts a drag of the step at `at` from its grip; a step that cannot move says why. */
  begin: (at: StepPath, origin: DragOrigin, event: PointerEvent<HTMLElement>) => void;
  /** How the node or row of the step at `at` shows now, or undefined when nothing is dragged. */
  stateOf: (at: StepPath) => DropState | undefined;
  /** The refusal to show on the row of the step at `at` while the pointer is over it. */
  reasonAt: (at: StepPath) => string | undefined;
  /** The dragged step's place and the place under the pointer, while a drag is on. */
  current: { at: StepPath; over: number | null } | null;
  /**
   * True once after a drag ended on the grip that started it: the click that follows is not a
   * click on the grip. Reading it resets it.
   */
  takeClick: () => boolean;
}

/**
 * Dragging a step by its grip with a pointer (WP-921 deliverables 2, 3 and 5), with the browser's
 * own pointer events: no capture, so the element under the pointer is the event's target, and
 * nodes and rows say which step they stand for with `data-drop-at`. Only the places `stepMoves`
 * allows are drop targets; Escape cancels; each start, target, result and refusal is announced.
 */
export function useStepDrag({
  graph,
  canvas,
  announce,
  onMove,
}: {
  graph: MappingGraph;
  canvas: Canvas;
  announce: (message: string) => void;
  onMove: (moves: StepMoves, to: number, origin: DragOrigin) => void;
}): StepDrag {
  const [drag, setDrag] = useState<Drag | null>(null);
  const live = useRef<Drag | null>(null);
  const update = useCallback((next: Drag | null) => {
    live.current = next;
    setDrag(next);
  }, []);
  const ate = useRef(false);

  const begin = useCallback(
    (at: StepPath, origin: DragOrigin, event: PointerEvent<HTMLElement>) => {
      if (event.button !== 0) return;
      ate.current = false;
      const moves = stepMoves(graph, canvas, at);
      if (moves.blocked !== undefined) {
        announce(blockedMessage(moves));
        return;
      }
      // A touch press captures the pointer to the grip; release it so moves reach what is under
      // the finger.
      const grip = event.currentTarget;
      if (grip.hasPointerCapture?.(event.pointerId)) grip.releasePointerCapture(event.pointerId);
      update({ moves, origin, active: false, over: null, x: event.clientX, y: event.clientY });
    },
    [graph, canvas, announce, update],
  );

  const pending = drag !== null;
  useEffect(() => {
    if (!pending) return;
    const placeIn = (d: Drag, target: EventTarget | null): number | null => {
      const at = placeOf(target);
      const i = at === null ? null : targetIndex(d.moves.at, at);
      return i === d.moves.at.at(-1) ? null : i;
    };
    const onPointerMove = (e: globalThis.PointerEvent) => {
      const d = live.current;
      if (!d) return;
      let next = d;
      if (!d.active) {
        if (Math.hypot(e.clientX - d.x, e.clientY - d.y) < SLOP) return;
        next = { ...d, active: true };
        announce(startMessage(d.moves));
      }
      const over = placeIn(next, e.target);
      if (over !== next.over && over !== null) announce(overMessage(next.moves, over));
      if (over !== next.over || next !== d) update({ ...next, over });
    };
    const onPointerUp = (e: globalThis.PointerEvent) => {
      const d = live.current;
      update(null);
      if (!d?.active) return;
      ate.current = true;
      const to = placeIn(d, e.target);
      if (to !== null && d.moves.choices.some((c) => c.to === to)) onMove(d.moves, to, d.origin);
      else if (to !== null) announce(refusedMessage(d.moves, to));
      else announce(missedMessage(d.moves));
    };
    const onCancel = () => {
      const d = live.current;
      update(null);
      if (d?.active) announce(cancelMessage(d.moves));
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      e.stopPropagation();
      onCancel();
    };
    window.addEventListener('pointermove', onPointerMove);
    window.addEventListener('pointerup', onPointerUp);
    window.addEventListener('pointercancel', onCancel);
    window.addEventListener('keydown', onKeyDown, true);
    return () => {
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('pointerup', onPointerUp);
      window.removeEventListener('pointercancel', onCancel);
      window.removeEventListener('keydown', onKeyDown, true);
    };
  }, [pending, announce, onMove, update]);

  const active = drag?.active ? drag : null;
  const stateOf = useCallback(
    (at: StepPath): DropState | undefined => {
      if (!active) return undefined;
      const i = targetIndex(active.moves.at, at);
      if (i === null) return 'dim';
      if (i === active.moves.at.at(-1)) return 'source';
      const allowed = active.moves.choices.some((c) => c.to === i);
      if (i === active.over) return allowed ? 'over' : 'refused-over';
      return allowed ? 'allowed' : 'refused';
    },
    [active],
  );
  const reasonAt = useCallback(
    (at: StepPath) =>
      stateOf(at) === 'refused-over'
        ? active?.moves.refused.get(targetIndex(active.moves.at, at) as number)
        : undefined,
    [active, stateOf],
  );
  const takeClick = useCallback(() => {
    const was = ate.current;
    ate.current = false;
    return was;
  }, []);
  // One object per drag state, so the canvas's nodes re-render only when it changes.
  return useMemo(
    () => ({
      begin,
      stateOf,
      reasonAt,
      current: active ? { at: active.moves.at, over: active.over } : null,
      takeClick,
    }),
    [begin, stateOf, reasonAt, active, takeClick],
  );
}
