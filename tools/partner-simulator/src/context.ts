import { type FaultProxy, type FaultProxyOptions, startFaultProxy } from './fault-proxy.ts';
import type { RemoteFolder } from './remote.ts';
import type { ScenarioResult, Symptom } from './report.ts';
import { connectSftpFolder, type SftpEndpoint } from './sftp.ts';
import type { WebhookInbox } from './webhook.ts';

/** Time for the simulator: wall-clock milliseconds and a sleep, replaceable in tests. */
export interface SimClock {
  now(): number;
  sleep(ms: number): Promise<void>;
}

export const systemClock: SimClock = {
  // biome-ignore lint/plugin: this is the simulator's clock adapter; everything else takes a SimClock (REQ-CON-006)
  now: () => Date.now(),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};

/** One structured log line; never payload content, file names or error messages. */
export interface SimLogEntry {
  level: 'error';
  msg: 'persona failed to run';
  persona: string;
  errorClass: string;
  code?: string;
}

/** Writes one JSON line to stderr. */
export const stderrLog = (entry: SimLogEntry): void => {
  process.stderr.write(`${JSON.stringify(entry)}\n`);
};

/** Everything a persona needs from the outside world; tests swap any part. */
export interface SimContext {
  seed: string;
  clock: SimClock;
  sftp: SftpEndpoint;
  /** Opens an SFTP session; `via` replaces host and port (the fault proxy). */
  openSftp(endpoint: SftpEndpoint): Promise<RemoteFolder>;
  startProxy(options: FaultProxyOptions): Promise<FaultProxy>;
  /** Root of the AS2 folder stub shared with Spur (WP-407 `LocalAs2Transport`). */
  as2StubRoot: string;
  /** The FlatFile http-in channel URL and API key. */
  httpIn?: { url: string; apiKey?: string };
  webhooks: WebhookInbox;
  fetch: typeof fetch;
  /** Structured log sink. */
  log(entry: SimLogEntry): void;
}

export const defaultContextParts = {
  clock: systemClock,
  openSftp: connectSftpFolder,
  startProxy: startFaultProxy,
  fetch: (...args: Parameters<typeof fetch>) => fetch(...args),
  log: stderrLog,
} satisfies Partial<SimContext>;

export interface Timing {
  responseTimeoutSeconds: number;
  pollIntervalMs: number;
  settleMs: number;
}

/** A symptom that says an expected response has not arrived (yet). */
const awaiting = (s: Symptom): boolean => s.startsWith('missing ');

/**
 * Collects responses with `check` until the response timeout passes or, once nothing expected
 * is missing any more, for a further settle window, and returns the last result. Stopping at
 * the first complete check would hide an unmatched or unexpected response that arrives after
 * the expected set; a checker still missing responses at the deadline reports them.
 */
export async function collectResponses<T extends { mismatches: Symptom[] }>(
  clock: SimClock,
  timing: Timing,
  check: () => Promise<T>,
): Promise<T> {
  const deadline = clock.now() + timing.responseTimeoutSeconds * 1000;
  let settleEnd: number | undefined;
  for (;;) {
    const result = await check();
    const now = clock.now();
    if (result.mismatches.some(awaiting)) settleEnd = undefined;
    else settleEnd ??= now + timing.settleMs;
    const end = Math.min(deadline, settleEnd ?? deadline);
    if (now >= end) return result;
    await clock.sleep(Math.min(timing.pollIntervalMs, end - now));
  }
}

/** Starts timing a scenario; `finish` fills in the duration. */
export function scenario(clock: SimClock, name: string) {
  const start = clock.now();
  return (result: Omit<ScenarioResult, 'scenario' | 'durationMs'>): ScenarioResult => ({
    scenario: name,
    ...result,
    durationMs: clock.now() - start,
  });
}
