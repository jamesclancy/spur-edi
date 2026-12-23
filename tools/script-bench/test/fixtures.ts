import type { BenchConfig, BenchResult, ChildResult, Machine } from '../src/schema.ts';

const s = (p50Ms: number, p95Ms = p50Ms * 1.2) => ({ runs: 3, p50Ms, p95Ms, maxMs: p95Ms + 1 });

/** A measurement with round numbers, for report and evidence tests. */
export const CHILD: ChildResult = {
  openMs: 50,
  compileMs: 120,
  scenarios: {
    fixed: s(15),
    input: s(25),
    reads: s(100),
    writes: s(130),
    section10: s(200, 320),
  },
  host: { parse: s(8), serialise: s(4) },
  inputBytes: 40_000,
  outputBytes: 70_000,
  peakRssBytes: 200 * 1024 * 1024,
  peakRssSource: 'vmhwm',
  heapLimitMiB: 1072,
};

export const ARM64: Machine = {
  arch: 'arm64',
  platform: 'linux',
  cpuModel: 'Neoverse-N1',
  cores: 4,
  totalMemoryBytes: 16 * 1024 ** 3,
  nodeVersion: 'v24.0.0',
  loadAverage: [0.5, 0.4, 0.3],
};

export const X64: Machine = { ...ARM64, arch: 'x64', cpuModel: 'Some x64 CPU' };

export const CONFIG: BenchConfig = {
  seed: 207,
  lines: 1_000,
  warmup: 5,
  iterations: 50,
  memoryCapMiB: 1024,
};

/** A tiny real configuration for smoke runs: no timing is asserted on it. */
export const TINY: BenchConfig = {
  seed: 7,
  lines: 5,
  warmup: 0,
  iterations: 2,
  memoryCapMiB: 1024,
};

export const keysOf = (r: BenchResult) => ({
  top: Object.keys(r).sort(),
  result: Object.keys(r.result).sort(),
  scenarios: Object.keys(r.result.scenarios).sort(),
  breakdown: Object.keys(r.breakdown).sort(),
});
