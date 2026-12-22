/** When file `index` is due, in milliseconds after the start. */
export function dueAt(
  index: number,
  rate: number,
  mode: 'steady' | 'burst',
  burstSize: number,
): number {
  if (mode === 'steady') return (index * 1000) / rate;
  // Bursts of `burstSize` files at once, spaced so the average rate is the target.
  return Math.floor(index / burstSize) * ((burstSize * 1000) / rate);
}

/** Nearest-rank percentile of sorted values; 0 for none. */
export function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0;
  const rank = Math.ceil((p / 100) * sorted.length);
  return sorted[Math.min(sorted.length, Math.max(1, rank)) - 1] as number;
}
