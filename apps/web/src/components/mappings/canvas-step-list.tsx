'use client';
import type { EditResult, MappingGraph, StepPath } from '@spur/mapping-graph';
import { moveStep, removeStep } from '@spur/mapping-graph';
import { Button, cn } from '@spur/ui';
import { type MutableRefObject, useEffect, useRef, useState } from 'react';
import type { Canvas } from '../../lib/mappings/canvas';
import { blockedMessage, type StepMoves, stepMoves } from '../../lib/mappings/canvas-moves';
import { MoveToMenu } from './move-to-menu';
import type { DragOrigin, DropState, StepDrag } from './use-step-drag';

/** Where focus goes after an edit from the list: the step's row and the button to focus in it. */
export interface Follow {
  at: readonly number[];
  action: string;
}

export interface CanvasStepListProps {
  graph: MappingGraph;
  canvas: Canvas;
  editable: boolean;
  /** The canvas's id prefix: the list's heading and the moves-off note use it. */
  ids: string;
  apply: (result: EditResult, done: string) => boolean;
  editInCode: (line: number, at: StepPath) => void;
  drag: StepDrag;
  /** Why each step that cannot move cannot, by step path key. */
  blocked: ReadonlyMap<string, string>;
  announce: (message: string) => void;
  onMoveTo: (moves: StepMoves, to: number, origin: DragOrigin) => void;
  onHighlight: (moves: StepMoves, to: number) => void;
  follow: MutableRefObject<Follow | null>;
}

const DROP_STYLE: Record<DropState, string> = {
  source: 'bg-muted',
  allowed: 'outline-dashed outline-1 outline-accent',
  over: 'outline-dashed outline-1 outline-accent',
  refused: 'opacity-60',
  'refused-over': 'opacity-80',
  dim: 'opacity-60',
};

/**
 * The step order (WP-833 AC4): each row moves and removes its step, offering only the moves the
 * graph library allows. WP-921: each row has a drag grip, shows an insertion line where a dragged
 * step would land and a refused place's reason, and a "Move to" menu of the allowed places.
 */
export function CanvasStepList({
  graph,
  canvas,
  editable,
  ids,
  apply,
  editInCode,
  drag,
  blocked,
  announce,
  onMoveTo,
  onHighlight,
  follow,
}: CanvasStepListProps) {
  // After Up, Down or "Move to", focus follows the moved step to its new row; after Remove it goes
  // to the row that took the removed step's place, else the one before it, else its loop's row. In
  // that row: the same button if it is still offered, else a move button, else the row (WCAG 2.4.3).
  const list = useRef<HTMLOListElement>(null);
  useEffect(() => {
    const pending = follow.current;
    if (!pending) return;
    follow.current = null;
    const { at, action } = pending;
    const i = at.at(-1) as number;
    const keys = [at, [...at.slice(0, -1), i - 1], at.slice(0, -1)].map((k) => k.join('.'));
    const row = keys
      .map((k) => list.current?.querySelector<HTMLElement>(`li[data-at="${k}"]`))
      .find((r) => r);
    if (!row) return;
    const enabled = (a: string) =>
      row.querySelector<HTMLElement>(`button[data-action="${a}"]:not(:disabled)`);
    (enabled(action) ?? enabled('up') ?? enabled('down') ?? row).focus();
  }, [canvas, follow]);

  const [menu, setMenu] = useState<string | null>(null);

  // The insertion line: above the step a dragged step passes going up, below the last row of the
  // step it passes going down (a loop's last row is its body's).
  const line = (() => {
    const now = drag.current;
    if (!now || now.over === null || drag.stateOf([...now.at.slice(0, -1), now.over]) !== 'over') {
      return null;
    }
    const target = [...now.at.slice(0, -1), now.over].join('.');
    if (now.over < (now.at.at(-1) as number)) return { key: target, where: 'before' as const };
    const inside = canvas.steps.filter((s) => {
      const k = s.at.join('.');
      return k === target || k.startsWith(`${target}.`);
    });
    return { key: inside.at(-1)?.at.join('.') ?? target, where: 'after' as const };
  })();

  return (
    <div className="flex flex-col gap-1 text-sm">
      <h3 id={`${ids}-steps`} className="font-semibold">
        Step order
      </h3>
      {canvas.movesOff && (
        <p id={`${ids}-moves-off`} className="text-xs text-fg-muted">
          {canvas.movesOff}
        </p>
      )}
      <ol ref={list} aria-labelledby={`${ids}-steps`} className="flex flex-col gap-1">
        {canvas.steps.map((s) => {
          const i = s.at.at(-1) as number;
          const key = s.at.join('.');
          const state = drag.stateOf(s.at);
          const reason = drag.reasonAt(s.at);
          const why = blocked.get(key);
          const describedBy =
            why === undefined
              ? undefined
              : canvas.movesOff
                ? `${ids}-moves-off`
                : `${ids}-blocked-${key}`;
          return (
            <li
              key={key}
              data-at={key}
              data-step={s.number}
              data-drop-at={key}
              data-drop={state === 'refused-over' ? 'refused' : state}
              data-insert={line?.key === key ? line.where : undefined}
              tabIndex={-1}
              style={{ paddingInlineStart: `${s.depth * 1.5}rem` }}
              className={cn(
                'flex flex-wrap items-center gap-2 rounded border-y-2 border-transparent',
                state && DROP_STYLE[state],
                line?.key === key &&
                  (line.where === 'before' ? 'border-t-accent' : 'border-b-accent'),
              )}
            >
              {editable && (
                // The grip is for pointers only: "Move to", Up and Down are its keyboard and
                // single-pointer alternatives (WCAG 2.5.7), so it is hidden from the
                // accessibility tree and takes no focus.
                <span
                  data-grip
                  aria-hidden="true"
                  title={`Drag step ${s.number}`}
                  onPointerDown={(e) => drag.begin(s.at, 'list', e)}
                  className="cursor-grab touch-none select-none px-1 text-fg-muted"
                >
                  ⠿
                </span>
              )}
              <span className="font-mono text-xs">
                {s.number}. {s.text}
              </span>
              {s.order && <span className="text-xs font-semibold">Order-bound: {s.order}</span>}
              {s.codeLine !== undefined && (
                <Button
                  variant="secondary"
                  className="px-2 py-0.5"
                  aria-label={`Edit step ${s.number} in code`}
                  onClick={() => editInCode(s.codeLine as number, s.at)}
                >
                  Edit in code
                </Button>
              )}
              {editable && (
                <span className="flex gap-1">
                  {(
                    [
                      ['Up', 'Move', 'up', s.up, i - 1],
                      ['Down', 'Move', 'down', s.down, i + 1],
                      ['Remove', 'Remove', '', s.remove, i],
                    ] as const
                  ).map(([text, verb, where, offered, to]) => {
                    const name = `${verb} step ${s.number}${where ? ` ${where}` : ''}`;
                    const done =
                      verb === 'Move'
                        ? `Moved step ${s.number} ${where}.`
                        : `Removed step ${s.number}.`;
                    return (
                      <Button
                        key={text}
                        variant="secondary"
                        className="px-2 py-0.5"
                        aria-label={name}
                        {...(verb === 'Move' && canvas.movesOff
                          ? { 'aria-describedby': `${ids}-moves-off` }
                          : {})}
                        data-action={where || 'remove'}
                        disabled={!offered}
                        onClick={() => {
                          const at = [...s.at.slice(0, -1), to];
                          const result =
                            verb === 'Remove' ? removeStep(graph, s.at) : moveStep(graph, s.at, to);
                          if (apply(result, done))
                            follow.current = { at, action: where || 'remove' };
                        }}
                      >
                        {text}
                      </Button>
                    );
                  })}
                  <MoveToMenu
                    number={s.number}
                    open={menu === key}
                    onOpenChange={(open) => setMenu(open ? key : null)}
                    getMoves={() => stepMoves(graph, canvas, s.at)}
                    {...(why === undefined ? {} : { blocked: why })}
                    {...(describedBy ? { describedBy } : {})}
                    onBlocked={() => announce(blockedMessage(stepMoves(graph, canvas, s.at)))}
                    onChoose={(moves, to) => {
                      setMenu(null);
                      onMoveTo(moves, to, 'list');
                    }}
                    onHighlight={onHighlight}
                  >
                    <Button
                      variant="secondary"
                      className="px-2 py-0.5"
                      aria-label={`Move to: step ${s.number}`}
                      data-action="move-to"
                    >
                      Move to
                    </Button>
                  </MoveToMenu>
                  {why !== undefined && !canvas.movesOff && (
                    <span id={`${ids}-blocked-${key}`} className="sr-only">
                      {why}
                    </span>
                  )}
                </span>
              )}
              {reason && (
                <span
                  className="w-full text-xs font-semibold"
                  style={{ paddingInlineStart: '1.5rem' }}
                >
                  Can't go here: {reason}
                </span>
              )}
            </li>
          );
        })}
      </ol>
    </div>
  );
}
