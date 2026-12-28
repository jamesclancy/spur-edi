import { ChannelFailure } from '../errors.ts';

/** Time a call may take beyond the server's statement timeout before the client gives up. */
export const DEADLINE_MARGIN_MS = 2_000;
/** Longest wait for a clean disconnect before the socket is destroyed. */
export const CLOSE_LIMIT_MS = 5_000;

/**
 * Client-side bounds of one database session (NFR-08), shared by the dialects: the server's
 * statement timeout works only while it answers. `run` races a call against a deadline a
 * little after the statement timeout and against the poll's or send's abort signal; on expiry
 * or abort `destroy` ends the connection at once and the call fails as a timeout
 * (CHANNEL_UNREACHABLE). A destroyed session refuses further calls.
 */
export function sessionGuard(
  options: { statementTimeoutMs: number; signal?: AbortSignal | undefined },
  destroyConnection: () => void,
) {
  const { signal } = options;
  const deadlineMs = options.statementTimeoutMs + DEADLINE_MARGIN_MS;
  let broken = false;
  const destroy = (): void => {
    broken = true;
    destroyConnection();
  };
  return {
    get broken() {
      return broken;
    },
    destroy,
    async run<T>(start: () => Promise<T>): Promise<T> {
      if (broken) throw new ChannelFailure('reset');
      if (signal?.aborted) {
        destroy();
        throw new ChannelFailure('timeout');
      }
      let timer: NodeJS.Timeout | undefined;
      let onAbort: (() => void) | undefined;
      const stop = new Promise<never>((_, reject) => {
        const fail = (): void => {
          destroy();
          reject(new ChannelFailure('timeout'));
        };
        timer = setTimeout(fail, deadlineMs);
        onAbort = fail;
        signal?.addEventListener('abort', fail, { once: true });
      });
      try {
        return await Promise.race([start(), stop]);
      } finally {
        clearTimeout(timer);
        if (onAbort !== undefined) signal?.removeEventListener('abort', onAbort);
      }
    },
    /** Ends the session cleanly, destroying it when that takes longer than CLOSE_LIMIT_MS. */
    async close(end: () => Promise<unknown>): Promise<void> {
      if (broken) return;
      let timer: NodeJS.Timeout | undefined;
      const limit = new Promise<void>((resolve) => {
        timer = setTimeout(() => {
          destroy();
          resolve();
        }, CLOSE_LIMIT_MS);
      });
      try {
        await Promise.race([end().catch(() => undefined), limit]);
      } finally {
        clearTimeout(timer);
      }
    },
  };
}
