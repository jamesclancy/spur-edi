import type { Readable } from 'node:stream';
import type { SpurError } from '@spur/domain';
import { ChannelFailure, toChannelError } from './errors.ts';
import type { OutgoingFile } from './types.ts';

// WP-410: how an outbound adapter honours `ctx.signal`. The deliver stage aborts it before its
// lease ends, so a send must be over soon after: a later run may write the same temporary name.

/**
 * Time a step that is under way gets to settle after the abort. A rename that the remote already
 * has can still report its success, and cleaning up is cut off after this long. At most three such
 * waits follow one abort (the step, the clean-up, the close), so a send ends within a second.
 */
export const STOP_GRACE_MS = 200;

/** What a stopped send rejects with: CHANNEL_UNREACHABLE, so the backoff schedule applies. */
export const sendTimeout = (): SpurError => toChannelError(new ChannelFailure('timeout'));

/** Throws the send timeout when the signal has aborted. */
export function throwIfStopped(signal: AbortSignal): void {
  if (signal.aborted) throw sendTimeout();
}

export interface StepOptions<T> {
  /** Interrupts the work when the signal aborts. Without it the work only gets the grace time. */
  stop?: () => void;
  /** Releases a result that arrives after the step was given up. */
  discard?: (late: T) => void;
}

function settleOrGiveUp<T>(
  signal: AbortSignal,
  work: () => Promise<T>,
  options: StepOptions<T>,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let timer: NodeJS.Timeout | undefined;
    let over = false;
    const onAbort = (): void => {
      timer = setTimeout(() => {
        over = true;
        reject(sendTimeout());
      }, STOP_GRACE_MS);
      options.stop?.();
    };
    const finish = (): void => {
      over = true;
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
    };
    work().then(
      (value) => {
        if (over) return options.discard?.(value);
        finish();
        resolve(value);
      },
      (error: unknown) => {
        if (over) return;
        finish();
        reject(signal.aborted ? sendTimeout() : error);
      },
    );
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Runs one step of a send. It does not start once the signal has aborted. When the signal aborts
 * while it runs, a success within the grace time still counts; anything else is the send timeout.
 */
export async function sendStep<T>(
  signal: AbortSignal,
  work: () => Promise<T>,
  options: StepOptions<T> = {},
): Promise<T> {
  throwIfStopped(signal);
  return settleOrGiveUp(signal, work, options);
}

/**
 * Runs work that follows the outcome, such as removing a temporary file: also after the abort, but
 * then only for the grace time and without a failure. Before the abort, failures are thrown.
 */
export async function tidyStep(signal: AbortSignal, work: () => Promise<unknown>): Promise<void> {
  try {
    await settleOrGiveUp(signal, work, {});
  } catch (error) {
    if (!signal.aborted) throw error;
  }
}

/** Opens the file's bytes; a stream that is no longer wanted is destroyed. */
export async function openSource(signal: AbortSignal, file: OutgoingFile): Promise<Readable> {
  const discard = (late: Readable): void => void late.destroy();
  const source = await sendStep(signal, () => file.open(), { discard });
  if (signal.aborted) {
    discard(source);
    throw sendTimeout();
  }
  return source;
}
