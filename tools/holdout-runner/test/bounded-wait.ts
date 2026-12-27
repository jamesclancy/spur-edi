// WP-608i deliverable 7: bounded waits for integration tests, so a scenario whose setup fails
// fails the test at once with its symptom instead of waiting for vitest's timeout.

/**
 * Polls `ready` every `pollMs` until it holds. Fails at once when `settled` settles first, with
 * `why` of what it gave (the run's symptoms), and after `deadlineMs`, naming the deadline.
 */
export async function waitUntil<T>(
  what: string,
  ready: () => boolean,
  settled: Promise<T>,
  why: (value: T) => string,
  deadlineMs: number,
  pollMs = 100,
): Promise<void> {
  const started = Date.now();
  let outcome: { value: T } | { error: unknown } | undefined;
  void settled.then(
    (value) => {
      outcome = { value };
    },
    (error: unknown) => {
      outcome = { error };
    },
  );
  for (;;) {
    if (ready()) return;
    if (outcome !== undefined) {
      // Review of #384: a rejected run keeps its own error, not "undefined".
      const ended =
        'value' in outcome
          ? why(outcome.value)
          : outcome.error instanceof Error
            ? outcome.error.message
            : String(outcome.error);
      throw new Error(`${what}: the run ended first: ${ended}`);
    }
    if (Date.now() - started >= deadlineMs) {
      throw new Error(`${what}: not within the ${Math.round(deadlineMs / 1000)} s deadline`);
    }
    await new Promise((r) => setTimeout(r, pollMs));
  }
}

/** `promise`, or a failure naming `what` and the deadline after `deadlineMs`. */
export async function within<T>(what: string, promise: Promise<T>, deadlineMs: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () =>
        reject(new Error(`${what}: not within the ${Math.round(deadlineMs / 1000)} s deadline`)),
      deadlineMs,
    );
  });
  try {
    return await Promise.race([promise, deadline]);
  } finally {
    clearTimeout(timer);
  }
}
