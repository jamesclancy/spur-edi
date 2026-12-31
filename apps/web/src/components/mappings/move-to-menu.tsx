'use client';
import { DropdownContent, DropdownItem, DropdownRoot, DropdownTrigger } from '@spur/ui';
import { type ReactElement, useMemo, useRef } from 'react';
import type { StepMoves } from '../../lib/mappings/canvas-moves';

export interface MoveToMenuProps {
  /** The step's number, for the menu's name. */
  number: number;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** The step's places; worked out only when the menu opens. */
  getMoves: () => StepMoves;
  /** Why the step cannot move: the trigger is then disabled and an attempt says why. */
  blocked?: string;
  /** Ids of the elements that describe the trigger (the reason when blocked). */
  describedBy?: string;
  onBlocked: () => void;
  onChoose: (moves: StepMoves, to: number) => void;
  /** A place got focus in the menu: the status line says where the step would land. */
  onHighlight: (moves: StepMoves, to: number) => void;
  /** False to ignore a click on the trigger (the end of a drag that started on it). */
  takeClick?: () => boolean;
  /** The button that opens the menu: the row's "Move to" button or a canvas node's grip. */
  children: ReactElement;
}

/**
 * The "Move to" menu of a step (WP-921 deliverable 4): only the places the step may go, one click
 * or tap each, and fully usable by keyboard (WCAG 2.5.7, REQ-WEB-007). A press on the trigger does
 * not open it, so a grip can start a drag; a click, Enter, Space or Down arrow does.
 */
export function MoveToMenu({
  number,
  open,
  onOpenChange,
  getMoves,
  blocked,
  describedBy,
  onBlocked,
  onChoose,
  onHighlight,
  takeClick,
  children,
}: MoveToMenuProps) {
  const chose = useRef(false);
  // The places are read once per opening.
  const moves = useMemo(() => (open ? getMoves() : null), [open]);
  const change = (next: boolean) => {
    if (next && blocked !== undefined) {
      onBlocked();
      return;
    }
    if (next) chose.current = false;
    onOpenChange(next);
  };
  return (
    // Not modal: the status line stays in the accessibility tree, to announce the place each item
    // would move the step to.
    <DropdownRoot modal={false} open={open && blocked === undefined} onOpenChange={change}>
      <DropdownTrigger
        asChild
        aria-disabled={blocked === undefined ? undefined : true}
        {...(describedBy ? { 'aria-describedby': describedBy } : {})}
        onPointerDown={(e) => e.preventDefault()}
        onClick={() => {
          if (takeClick?.()) return;
          change(true);
        }}
      >
        {children}
      </DropdownTrigger>
      {moves && (
        <DropdownContent
          aria-label={`Move step ${number} to`}
          align="start"
          onCloseAutoFocus={(e) => {
            // After a move focus follows the moved step, not the trigger (WCAG 2.4.3).
            if (chose.current) e.preventDefault();
          }}
        >
          {moves.choices.map((c) => (
            <DropdownItem
              key={c.to}
              onFocus={() => onHighlight(moves, c.to)}
              onSelect={() => {
                chose.current = true;
                onChoose(moves, c.to);
              }}
            >
              {c.label}
            </DropdownItem>
          ))}
        </DropdownContent>
      )}
    </DropdownRoot>
  );
}
