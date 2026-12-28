import { SetupError } from './target.ts';

// WP-608j: every call the runner makes ends. It answers, fails with a named reason after a bounded
// time, or fails at once when its session or target closes. Reasons name the operation only.

/** The default bound of one API request, its body included (WP-608j deliverable 1). */
export const REQUEST_TIMEOUT_MS = 30_000;

/** `<what> failed (SESSION_CLOSED)`: the session or target closed while the call was pending. */
export const sessionClosed = (what: string): SetupError =>
  new SetupError(`${what} failed (SESSION_CLOSED)`);

/** `<what> failed (TIMEOUT after <n> s)`. */
export const timedOut = (what: string, ms: number): SetupError =>
  new SetupError(`${what} failed (TIMEOUT after ${Math.round(ms / 100) / 10} s)`);

/** Sleeps `ms`, or less when `stop` aborts first. */
export const sleepUnless = (ms: number, stop: AbortSignal): Promise<void> =>
  new Promise<void>((resolve) => {
    if (stop.aborted) return resolve();
    const done = () => {
      clearTimeout(timer);
      stop.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, Math.max(0, ms));
    stop.addEventListener('abort', done);
  });

/**
 * `work`, or a `SESSION_CLOSED` failure naming `what` as soon as `signal` aborts (at once when it
 * has already). The work itself goes on; its result is dropped.
 */
export function endsOn<T>(
  signal: AbortSignal | undefined,
  what: string,
  work: Promise<T>,
): Promise<T> {
  if (signal === undefined) return work;
  if (signal.aborted) {
    work.catch(() => {});
    return Promise.reject(sessionClosed(what));
  }
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(sessionClosed(what));
    signal.addEventListener('abort', abort, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}

/**
 * Runs `work` with one signal that aborts after `timeoutMs` or when `signal` does, and races it
 * against that signal, so a body read that never ends is bounded too. A timeout fails with
 * `TIMEOUT`, an abort with `SESSION_CLOSED`, both naming `what` only.
 */
export async function bounded<T>(
  what: string,
  options: { timeoutMs?: number | undefined; signal?: AbortSignal | undefined },
  work: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const timeoutMs = options.timeoutMs ?? REQUEST_TIMEOUT_MS;
  if (options.signal?.aborted === true) throw sessionClosed(what);
  const controller = new AbortController();
  let reason: SetupError | undefined;
  const end = (error: SetupError) => {
    reason ??= error;
    controller.abort(reason);
  };
  const timer = setTimeout(() => end(timedOut(what, timeoutMs)), timeoutMs);
  const onAbort = () => end(sessionClosed(what));
  options.signal?.addEventListener('abort', onAbort, { once: true });
  const ended = new Promise<never>((_, reject) => {
    controller.signal.addEventListener('abort', () => reject(reason), { once: true });
  });
  try {
    return await Promise.race([work(controller.signal), ended]);
  } catch (error) {
    throw reason ?? error;
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener('abort', onAbort);
    ended.catch(() => {});
  }
}
