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

/** How far, in CSS pixels, the pointer moves before a press becomes a drag. */
const SLOP = 4;

/** The place a pointer event's target stands for: the nearest element with `data-drop-at`. */
const placeOf = (target: EventTarget | null): StepPath | null =>
  target instanceof Element
    ? parseAt(target.closest('[data-drop-at]')?.getAttribute('data-drop-at'))
    : null;

/** What a pointer drag does at each moment; the drag of a step and of a palette function share it. */
export interface PointerDragSpec<T, P> {
  /** The drop place a pointer event's target stands for, or null. */
  placeOf: (item: T, target: EventTarget | null) => P | null;
  /** The pointer moved far enough: the press is a drag. */
  onStart: (item: T) => void;
  /** The pointer came over a place. */
  onOver: (item: T, place: P) => void;
  /** The pointer was released over a place, or over none. */
  onDrop: (item: T, place: P | null) => void;
  /** Escape or a cancelled pointer ended the drag. */
  onCancel: (item: T) => void;
}

interface Drag<T, P> {
  item: T;
  /** Set once the pointer has moved far enough: a press without a move is a click. */
  active: boolean;
  /** The place under the pointer. */
  over: P | null;
  x: number;
  y: number;
}

export interface PointerDrag<T, P> {
  /** Starts a press that becomes a drag once the pointer moves. */
  start: (item: T, event: PointerEvent<HTMLElement>) => void;
  /** The item and the place under the pointer while a drag is on. */
  active: { item: T; over: P | null } | null;
  /** True once after a drag ended: the click that follows is not a click. Reading it resets it. */
  takeClick: () => boolean;
}

/**
 * A pointer drag with the browser's own pointer events (WP-921, reused by WP-923's palette): no
 * capture, so the element under the pointer is the event's target; Escape cancels.
 */
export function usePointerDrag<T, P>(spec: PointerDragSpec<T, P>): PointerDrag<T, P> {
  const [drag, setDrag] = useState<Drag<T, P> | null>(null);
  const live = useRef<Drag<T, P> | null>(null);
  const handlers = useRef(spec);
  handlers.current = spec;
  const update = useCallback((next: Drag<T, P> | null) => {
    live.current = next;
    setDrag(next);
  }, []);
  const ate = useRef(false);

  const start = useCallback(
    (item: T, event: PointerEvent<HTMLElement>) => {
      ate.current = false;
      // A touch press captures the pointer to the grip; release it so moves reach what is under
      // the finger.
      const grip = event.currentTarget;
      if (grip.hasPointerCapture?.(event.pointerId)) grip.releasePointerCapture(event.pointerId);
      update({ item, active: false, over: null, x: event.clientX, y: event.clientY });
    },
    [update],
  );

  const pending = drag !== null;
  useEffect(() => {
    if (!pending) return;
    const h = () => handlers.current;
    const onPointerMove = (e: globalThis.PointerEvent) => {
      const d = live.current;
      if (!d) return;
      let next = d;
      if (!d.active) {
        if (Math.hypot(e.clientX - d.x, e.clientY - d.y) < SLOP) return;
        next = { ...d, active: true };
        h().onStart(d.item);
      }
      const over = h().placeOf(next.item, e.target);
      if (over !== next.over && over !== null) h().onOver(next.item, over);
      if (over !== next.over || next !== d) update({ ...next, over });
    };
    const onPointerUp = (e: globalThis.PointerEvent) => {
      const d = live.current;
      update(null);
      if (!d?.active) return;
      ate.current = true;
      h().onDrop(d.item, h().placeOf(d.item, e.target));
    };
    const onCancel = () => {
      const d = live.current;
      update(null);
      if (d?.active) h().onCancel(d.item);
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
  }, [pending, update]);

  const takeClick = useCallback(() => {
    const was = ate.current;
    ate.current = false;
    return was;
  }, []);
  const active = drag?.active ? drag : null;
  const shown = useMemo(() => (active ? { item: active.item, over: active.over } : null), [active]);
  return useMemo(() => ({ start, active: shown, takeClick }), [start, shown, takeClick]);
}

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
  const pointer = usePointerDrag<{ moves: StepMoves; origin: DragOrigin }, number>({
    placeOf: ({ moves }, target) => {
      const at = placeOf(target);
      const i = at === null ? null : targetIndex(moves.at, at);
      return i === moves.at.at(-1) ? null : i;
    },
    onStart: ({ moves }) => announce(startMessage(moves)),
    onOver: ({ moves }, over) => announce(overMessage(moves, over)),
    onDrop: ({ moves, origin }, to) => {
      if (to !== null && moves.choices.some((c) => c.to === to)) onMove(moves, to, origin);
      else if (to !== null) announce(refusedMessage(moves, to));
      else announce(missedMessage(moves));
    },
    onCancel: ({ moves }) => announce(cancelMessage(moves)),
  });
  const { start, takeClick } = pointer;

  const begin = useCallback(
    (at: StepPath, origin: DragOrigin, event: PointerEvent<HTMLElement>) => {
      if (event.button !== 0) return;
      const moves = stepMoves(graph, canvas, at);
      if (moves.blocked !== undefined) {
        announce(blockedMessage(moves));
        return;
      }
      start({ moves, origin }, event);
    },
    [graph, canvas, announce, start],
  );

  const active = pointer.active;
  const stateOf = useCallback(
    (at: StepPath): DropState | undefined => {
      if (!active) return undefined;
      const { moves } = active.item;
      const i = targetIndex(moves.at, at);
      if (i === null) return 'dim';
      if (i === moves.at.at(-1)) return 'source';
      const allowed = moves.choices.some((c) => c.to === i);
      if (i === active.over) return allowed ? 'over' : 'refused-over';
      return allowed ? 'allowed' : 'refused';
    },
    [active],
  );
  const reasonAt = useCallback(
    (at: StepPath) =>
      stateOf(at) === 'refused-over'
        ? active?.item.moves.refused.get(targetIndex(active.item.moves.at, at) as number)
        : undefined,
    [active, stateOf],
  );
  // One object per drag state, so the canvas's nodes re-render only when it changes.
  return useMemo(
    () => ({
      begin,
      stateOf,
      reasonAt,
      current: active ? { at: active.item.moves.at, over: active.over } : null,
      takeClick,
    }),
    [begin, stateOf, reasonAt, active, takeClick],
  );
}
