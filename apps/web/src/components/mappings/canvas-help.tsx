'use client';
import {
  Button,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogRoot,
  DialogTitle,
  DialogTrigger,
} from '@spur/ui';
import { SHORTCUTS } from '../../lib/mappings/canvas-a11y';

export interface CanvasHelpProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Viewers get only the shortcuts that move focus and open nodes. */
  editable: boolean;
}

const READ_ONLY = new Set(['next', 'previous', 'first', 'last', 'open', 'help']);

/** The canvas's keyboard shortcuts (WP-836 deliverable 1), opened by its button or `?`. */
export function CanvasHelp({ open, onOpenChange, editable }: CanvasHelpProps) {
  const rows = SHORTCUTS.filter((s) => editable || READ_ONLY.has(s.command));
  return (
    <DialogRoot open={open} onOpenChange={onOpenChange}>
      <DialogTrigger asChild>
        <Button variant="secondary" className="self-start px-2 py-0.5">
          Keyboard shortcuts
        </Button>
      </DialogTrigger>
      <DialogContent className="max-w-xl">
        <DialogTitle className="text-lg font-semibold">Canvas keyboard shortcuts</DialogTitle>
        <DialogDescription className="mt-1 text-sm">
          Tab to the canvas, then use these keys on a node.
        </DialogDescription>
        <table className="mt-3 w-full text-left text-sm">
          <thead>
            <tr>
              <th scope="col" className="py-1 pr-3">
                Keys
              </th>
              <th scope="col" className="py-1">
                Action
              </th>
            </tr>
          </thead>
          <tbody>
            {rows.map((s) => (
              <tr key={s.command} className="border-t border-border">
                <td className="py-1 pr-3 font-mono">{s.keys}</td>
                <td className="py-1">{s.does}</td>
              </tr>
            ))}
          </tbody>
        </table>
        <div className="mt-4 flex justify-end">
          <DialogClose asChild>
            <Button variant="secondary">Close</Button>
          </DialogClose>
        </div>
      </DialogContent>
    </DialogRoot>
  );
}
