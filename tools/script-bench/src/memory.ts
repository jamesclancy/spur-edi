// The true peak resident set of the measured process (WP-207 review, the WP-113 approach in
// tools/codec-bench/src/memory.ts). On Linux it is VmHWM from /proc/self/status, the kernel's
// high-water mark, so a spike inside a run is counted even if it is gone when the run returns.
// Elsewhere it is `process.resourceUsage().maxRSS`, the process lifetime maximum. Both cover the
// QuickJS worker threads and their WebAssembly memory, which live outside V8's old space, so this
// is the check that holds the 1,024 MiB cap (Q-229).
import { readFileSync } from 'node:fs';

export type PeakSource = 'vmhwm' | 'maxrss';

export interface PeakRss {
  bytes: number;
  source: PeakSource;
}

/** Reads a text file; tests pass a stand-in. */
export type ReadFile = (path: string) => string;

const readText: ReadFile = (path) => readFileSync(path, 'utf8');

/** The process's peak resident set so far. */
export function peakRss(read: ReadFile = readText): PeakRss {
  try {
    const match = /^VmHWM:\s+(\d+) kB$/m.exec(read('/proc/self/status'));
    if (match !== null) return { bytes: Number(match[1]) * 1024, source: 'vmhwm' };
  } catch {
    // Not Linux, or /proc is not mounted: fall back to maxRSS.
  }
  return { bytes: process.resourceUsage().maxRSS * 1024, source: 'maxrss' };
}

/** Throws when the peak resident set has passed `capBytes`; returns the peak otherwise. */
export function checkPeak(capBytes: number, read: ReadFile = readText): PeakRss {
  const peak = peakRss(read);
  if (peak.bytes > capBytes) {
    throw new Error(
      `The benchmark's peak resident set (${peak.bytes} bytes, ${peak.source}) passed its memory cap of ${capBytes} bytes`,
    );
  }
  return peak;
}
