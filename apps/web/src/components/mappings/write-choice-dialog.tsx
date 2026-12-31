'use client';
import type { EditFailure, EditResult, MappingGraph } from '@spur/mapping-graph';
import {
  Button,
  cn,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogRoot,
  DialogTitle,
  focusRing,
} from '@spur/ui';
import { type ReactNode, useCallback, useId, useState } from 'react';
import {
  type AskWrite,
  askMessage,
  choiceLine,
  choiceMessage,
  isAsk,
  planWrite,
  printExpr,
  type WriteChoice,
  type WriteRequest,
  writeChoice,
} from '../../lib/mappings/canvas-write';

type Option = 'replace' | 'first' | 'join';

const choiceOf = (option: Option, separator: string): WriteChoice =>
  option === 'replace'
    ? { mode: 'replace' }
    : option === 'first'
      ? { mode: 'combine', combine: { form: 'first' } }
      : { mode: 'combine', combine: { form: 'join', separator } };

const OPTIONS: Array<{ option: Option; label: string }> = [
  { option: 'replace', label: 'Replace the current value' },
  { option: 'first', label: 'Combine: use the first that is present' },
  { option: 'join', label: 'Combine: join as text' },
];

export interface WriteChoiceDialogProps {
  ask: AskWrite;
  onConfirm: (choice: WriteChoice) => void;
  onCancel: () => void;
  /** The element focus goes back to on close: the drop target or the form (WP-922 deliverable 2). */
  returnFocus: () => HTMLElement | null;
}

/**
 * The confirm step of a write to a mapped field (WP-922, REQ-WEB-024, Q-1171): names the field and
 * step, shows the current value, the new value and the line each choice prints, warns when
 * replacing removes an order-bound call, and changes nothing until Replace or Combine is pressed.
 * The choices are radio buttons described by their printed line (REQ-WEB-007); Escape cancels.
 */
export function WriteChoiceDialog({
  ask,
  onConfirm,
  onCancel,
  returnFocus,
}: WriteChoiceDialogProps) {
  const ids = useId();
  const [option, setOption] = useState<Option>('replace');
  const [separator, setSeparator] = useState(' ');
  const choice = choiceOf(option, separator);
  return (
    <DialogRoot
      open
      onOpenChange={(open) => {
        if (!open) onCancel();
      }}
    >
      <DialogContent
        className="max-w-2xl"
        onCloseAutoFocus={(event) => {
          const back = returnFocus();
          if (!back) return;
          event.preventDefault();
          back.focus();
        }}
      >
        <DialogTitle className="text-lg font-semibold">{ask.field} is already mapped</DialogTitle>
        <DialogDescription className="mt-1 text-sm">
          Step {ask.step} sets it. Choose what the new value does; nothing changes until you
          confirm.
        </DialogDescription>
        <dl className="mt-3 grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-sm">
          <dt className="font-semibold">Current value</dt>
          <dd>
            <code className="break-all">{printExpr(ask.current)}</code>
          </dd>
          <dt className="font-semibold">New value</dt>
          <dd>
            <code className="break-all">{printExpr(ask.request.value)}</code>
          </dd>
        </dl>
        <form
          className="mt-3 flex flex-col gap-3"
          onSubmit={(event) => {
            event.preventDefault();
            onConfirm(choice);
          }}
        >
          <fieldset className="flex flex-col gap-2">
            <legend className="mb-1 text-sm font-semibold">What to do</legend>
            {OPTIONS.map(({ option: o, label }) => {
              const line = choiceLine(ask, choiceOf(o, separator));
              const warn = o === 'replace' && ask.removes !== null;
              return (
                <div key={o} className="flex flex-col gap-1 text-sm">
                  <label className="flex items-center gap-2">
                    <input
                      type="radio"
                      name={`${ids}-choice`}
                      value={o}
                      checked={option === o}
                      onChange={() => setOption(o)}
                      aria-describedby={`${ids}-${o}-line${warn ? ` ${ids}-warn` : ''}`}
                      className={focusRing}
                    />
                    {label}
                  </label>
                  <code id={`${ids}-${o}-line`} className="ml-6 break-all text-xs">
                    {line}
                  </code>
                  {warn && (
                    <p id={`${ids}-warn`} className="ml-6 text-xs font-semibold">
                      Replacing removes {ask.removes} from the current value: that call no longer
                      runs.
                    </p>
                  )}
                </div>
              );
            })}
            <label className="ml-6 flex flex-col gap-1 text-sm">
              Separator for join as text
              <input
                value={separator}
                onChange={(e) => {
                  setSeparator(e.target.value);
                  setOption('join');
                }}
                className={cn(
                  'w-32 rounded-md border border-border bg-surface px-2 py-1 font-mono text-fg',
                  focusRing,
                )}
              />
            </label>
          </fieldset>
          <div className="flex justify-end gap-2">
            <DialogClose asChild>
              <Button variant="secondary">Cancel</Button>
            </DialogClose>
            <Button type="submit">{option === 'replace' ? 'Replace' : 'Combine'}</Button>
          </div>
        </form>
      </DialogContent>
    </DialogRoot>
  );
}

/** What a write announces when it is done, and where focus goes back after the dialog. */
export interface WriteOptions {
  /** The status line after a write with no question. */
  done: string;
  /** How the status line names the new value: `BGM · 1004`. */
  source: string;
  returnFocus: () => HTMLElement | null;
}

/**
 * Writes a field for the canvas (WP-922): straight away when it is not mapped, else through the
 * confirm dialog, which the returned `dialog` renders. `apply` is the canvas's: it shows a refusal
 * or the done message and hands the edited graph on.
 */
export function useWriteChoice(
  graph: MappingGraph,
  apply: (result: EditResult, done: string) => boolean,
  announce: (message: string) => void,
): {
  write: (request: WriteRequest | EditFailure, options: WriteOptions) => void;
  dialog: ReactNode;
} {
  const [pending, setPending] = useState<{ ask: AskWrite; options: WriteOptions } | null>(null);
  const write = useCallback(
    (request: WriteRequest | EditFailure, options: WriteOptions) => {
      const plan = planWrite(graph, request);
      if (!isAsk(plan)) {
        apply(plan, options.done);
        return;
      }
      announce(askMessage(plan));
      setPending({ ask: plan, options });
    },
    [graph, apply, announce],
  );
  const dialog = pending && (
    <WriteChoiceDialog
      ask={pending.ask}
      returnFocus={pending.options.returnFocus}
      onCancel={() => {
        setPending(null);
        announce('Not changed.');
      }}
      onConfirm={(choice) => {
        setPending(null);
        apply(
          writeChoice(graph, pending.ask, choice),
          choiceMessage(pending.ask, choice, pending.options.source),
        );
      }}
    />
  );
  return { write, dialog };
}
