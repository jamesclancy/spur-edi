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
}

export const defaultContextParts = {
  clock: systemClock,
  openSftp: connectSftpFolder,
  startProxy: startFaultProxy,
  fetch: (...args: Parameters<typeof fetch>) => fetch(...args),
} satisfies Partial<SimContext>;

export interface Timing {
  responseTimeoutSeconds: number;
  pollIntervalMs: number;
}

/**
 * Polls `check` until it reports no mismatches or the response timeout passes, and returns the
 * last result: a checker that is still missing responses at the deadline reports them.
 */
export async function pollUntilClean<T extends { mismatches: Symptom[] }>(
  clock: SimClock,
  timing: Timing,
  check: () => Promise<T>,
): Promise<T> {
  const deadline = clock.now() + timing.responseTimeoutSeconds * 1000;
  for (;;) {
    const result = await check();
    if (result.mismatches.length === 0 || clock.now() >= deadline) return result;
    await clock.sleep(Math.min(timing.pollIntervalMs, Math.max(0, deadline - clock.now())));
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
