import { describe, expect, it } from 'vitest';
import { checkPeak, peakRss } from '../src/memory.ts';

// WP-207 review: the cap and the G2 evidence rule read the true peak resident set (Q-229).
const status = (kb: number) =>
  `Name:\tnode\nVmPeak:\t 9999999 kB\nVmHWM:\t ${kb} kB\nVmRSS:\t 1 kB\n`;

describe('Q-229 AC8 peak resident set', () => {
  it('reads the kernel high-water mark (VmHWM), not the current size', () => {
    expect(peakRss(() => status(300_000))).toEqual({ bytes: 300_000 * 1024, source: 'vmhwm' });
  });

  it('falls back to maxRSS when /proc cannot be read or has no VmHWM', () => {
    const missing = peakRss(() => {
      throw new Error('ENOENT');
    });
    expect(missing.source).toBe('maxrss');
    expect(missing.bytes).toBeGreaterThan(0);
    expect(peakRss(() => 'Name:\tnode\n').source).toBe('maxrss');
  });

  it('a peak past the cap throws, even when the current size is back under it', () => {
    const read = () => status(1_100 * 1024);
    expect(() => checkPeak(1_024 * 1024 * 1024, read)).toThrow(/passed its memory cap/);
    expect(checkPeak(2_048 * 1024 * 1024, read).bytes).toBe(1_100 * 1024 * 1024);
  });

  it('reads this process on the real system', () => {
    const peak = peakRss();
    expect(peak.bytes).toBeGreaterThanOrEqual(process.memoryUsage.rss() - 64 * 1024 * 1024);
  });
});
