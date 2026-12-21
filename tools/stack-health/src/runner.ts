import { setTimeout as delay } from 'node:timers/promises';

/** One protocol-level check. It throws, or rejects, until the service is healthy. */
export interface Probe {
  name: string;
  check(signal: AbortSignal): Promise<void>;
}

export interface ProbeResult {
  name: string;
  ok: boolean;
  /** Time from start until healthy, or until giving up. */
  elapsedMs: number;
  attempts: number;
  error?: string;
}

export interface WaitOptions {
  /** Give up on a service after this long. */
  timeoutMs: number;
  /** Pause between failed attempts. */
  intervalMs?: number;
  /** Upper bound for one attempt. */
  attemptTimeoutMs?: number;
  /** Monotonic milliseconds; injectable for tests. */
  now?: () => number;
}

const message = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** Runs one attempt, abandoning it when the signal fires even if the probe ignores the signal. */
async function attempt(probe: Probe, timeoutMs: number): Promise<void> {
  const controller = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new Error(`attempt timed out after ${timeoutMs} ms`));
    }, timeoutMs);
  });
  try {
    await Promise.race([probe.check(controller.signal), timeout]);
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}

/** Retries one probe until it passes or the deadline passes. */
export async function waitForProbe(probe: Probe, options: WaitOptions): Promise<ProbeResult> {
  const now = options.now ?? (() => performance.now());
  const interval = options.intervalMs ?? 1_000;
  const perAttempt = options.attemptTimeoutMs ?? 5_000;
  const start = now();
  let attempts = 0;
  let lastError = 'not attempted';
  for (;;) {
    const remaining = options.timeoutMs - (now() - start);
    if (remaining <= 0) break;
    attempts += 1;
    try {
      await attempt(probe, Math.max(1, Math.ceil(Math.min(perAttempt, remaining))));
      return { name: probe.name, ok: true, elapsedMs: now() - start, attempts };
    } catch (err) {
      lastError = message(err);
    }
    const left = options.timeoutMs - (now() - start);
    if (left <= 0) break;
    await delay(Math.min(interval, left));
  }
  return { name: probe.name, ok: false, elapsedMs: now() - start, attempts, error: lastError };
}

/** Waits for every probe in parallel; results keep the input order. */
export function waitForAll(probes: readonly Probe[], options: WaitOptions): Promise<ProbeResult[]> {
  return Promise.all(probes.map((p) => waitForProbe(p, options)));
}

/** One line per service, for example `ok    postgres            2.4s`. */
export function formatResult(result: ProbeResult, nameWidth = 20): string {
  const seconds = `${(result.elapsedMs / 1000).toFixed(1)}s`;
  const name = result.name.padEnd(nameWidth);
  if (result.ok) return `ok    ${name}${seconds}`;
  return `FAIL  ${name}unhealthy after ${seconds} (${result.attempts} attempts): ${result.error ?? 'unknown error'}`;
}
