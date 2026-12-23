// p50, p95 and max of measured times (nearest-rank percentiles, Q-229).
import type { Stats } from './schema.ts';

const round = (ms: number): number => Math.round(ms * 100) / 100;

export function stats(times: readonly number[]): Stats {
  if (times.length === 0) throw new Error('No times to summarise');
  const sorted = [...times].sort((a, b) => a - b);
  const rank = (p: number) => sorted[Math.max(0, Math.ceil(p * sorted.length) - 1)] as number;
  return {
    runs: sorted.length,
    p50Ms: round(rank(0.5)),
    p95Ms: round(rank(0.95)),
    maxMs: round(sorted[sorted.length - 1] as number),
  };
}
