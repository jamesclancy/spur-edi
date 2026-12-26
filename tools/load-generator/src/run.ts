import { createHash } from 'node:crypto';
import type { LoadOptions } from './config.ts';
import { type LoadFile, loadFile } from './files.ts';
import { dueAt, percentile } from './schedule.ts';
import type { LoadTarget } from './targets/types.ts';

export interface LoadReport {
  channel: LoadOptions['channel'];
  mode: LoadOptions['mode'];
  partners: number;
  targetRate: number;
  filesPlanned: number;
  filesSent: number;
  errors: number;
  /** Seconds from the start to the later of the planned window end and the last send's end. */
  elapsedSeconds: number;
  /** The planned send window: files planned divided by the target rate. */
  plannedSeconds: number;
  /** Seconds from the start to the start of the last send: past `plannedSeconds` when sends fell behind. */
  sendWindowSeconds: number;
  achievedRate: number;
  /** Send-side latency in milliseconds: from starting a send until the twin took the file. */
  latencyMs: { p50: number; p95: number; p99: number; max: number };
  /** SHA-256 over the names and contents sent: equal for two runs with one seed (AC8). */
  fileSetSha256: string;
}

export interface LoadDeps {
  target: LoadTarget;
  /** A monotonic clock in milliseconds. */
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  /** File i of the run; default the synthetic ORDERS file (`loadFile`). Timing tests pass a cheap one. */
  file?: (index: number) => LoadFile;
}

/** The planned file set of a run, in send order. */
export function plannedFiles(o: LoadOptions): LoadFile[] {
  const count = Math.max(1, Math.round(o.rate * o.duration));
  return Array.from({ length: count }, (_, i) => loadFile(o.seed, i, o.partners, o.lines));
}

/**
 * Sends the planned files at the target rate (NFR-02, local burst only): file i is due at
 * i / rate seconds (steady), or with its burst (burst). At most `maxInFlight` sends run at once;
 * a send that is late starts at once, so the run catches up when the twin allows.
 */
export async function runLoad(o: LoadOptions, deps: LoadDeps): Promise<LoadReport> {
  // Made one at a time, so a 24-hour run (NFR-01) never holds its whole file set.
  const count = Math.max(1, Math.round(o.rate * o.duration));
  const make = deps.file ?? ((i: number) => loadFile(o.seed, i, o.partners, o.lines));
  const files = {
    length: count,
    *[Symbol.iterator]() {
      for (let i = 0; i < count; i += 1) yield make(i);
    },
  };
  const digest = createHash('sha256');
  const burstSize = o.burstSize ?? Math.max(1, Math.round(o.rate));
  const latencies: number[] = [];
  const inFlight = new Set<Promise<void>>();
  let errors = 0;
  let lastEnd = 0;
  let lastBegan = 0;
  const start = deps.now();
  for (const file of files) {
    // As fileSetDigest does, one file at a time.
    digest.update(file.name).update('\0').update(createHash('sha256').update(file.bytes).digest());
    const wait = start + dueAt(file.index, o.rate, o.mode, burstSize) - deps.now();
    if (wait > 0) await deps.sleep(wait);
    while (inFlight.size >= o.maxInFlight) await Promise.race(inFlight);
    const began = deps.now();
    lastBegan = began;
    const send: Promise<void> = deps.target
      .send(file.name, file.bytes)
      .then(
        () => {
          latencies.push(deps.now() - began);
        },
        () => {
          errors += 1;
        },
      )
      .finally(() => {
        lastEnd = Math.max(lastEnd, deps.now());
        inFlight.delete(send);
      });
    inFlight.add(send);
  }
  await Promise.all(inFlight);
  const windowMs = (files.length * 1000) / o.rate;
  const elapsedMs = Math.max(windowMs, lastEnd - start);
  const sorted = [...latencies].sort((a, b) => a - b);
  const round = (n: number): number => Math.round(n * 100) / 100;
  return {
    channel: o.channel,
    mode: o.mode,
    partners: o.partners,
    targetRate: o.rate,
    filesPlanned: files.length,
    filesSent: latencies.length,
    errors,
    elapsedSeconds: round(elapsedMs / 1000),
    plannedSeconds: windowMs / 1000,
    sendWindowSeconds: round((lastBegan - start) / 1000),
    achievedRate: round(latencies.length / (elapsedMs / 1000)),
    latencyMs: {
      p50: round(percentile(sorted, 50)),
      p95: round(percentile(sorted, 95)),
      p99: round(percentile(sorted, 99)),
      max: round(sorted.at(-1) ?? 0),
    },
    fileSetSha256: digest.digest('hex'),
  };
}

export function formatLoadReport(r: LoadReport): string {
  return [
    `load: ${r.channel}, ${r.mode}, ${r.partners} partners, target ${r.targetRate} files/s`,
    `files sent ${r.filesSent} of ${r.filesPlanned}, errors ${r.errors}, ${r.elapsedSeconds}s`,
    `achieved rate ${r.achievedRate} files/s (${Math.round((r.achievedRate / r.targetRate) * 1000) / 10}% of target)`,
    `send latency ms: p50 ${r.latencyMs.p50}, p95 ${r.latencyMs.p95}, p99 ${r.latencyMs.p99}, max ${r.latencyMs.max}`,
    `file set sha256 ${r.fileSetSha256}`,
    '',
  ].join('\n');
}
