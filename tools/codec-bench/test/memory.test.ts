// The memory meter (WP-113): VmHWM reset at the baseline on Linux, the lifetime maximum elsewhere,
// and the 1,024 MB cap enforced on the resident set (Q-032).
import { describe, expect, it } from 'vitest';
import { MemoryMeter, type ProcFiles } from '../src/memory.ts';

const GIB = 1024 ** 3;

function fakeProc(status: string | Error, writable = true): ProcFiles & { writes: string[] } {
  const writes: string[] = [];
  return {
    writes,
    read: () => {
      if (status instanceof Error) throw status;
      return status;
    },
    write: (path, text) => {
      if (!writable) throw new Error('EACCES');
      writes.push(`${path}=${text}`);
    },
  };
}

describe('memory meter', () => {
  it('Q-032 resets VmHWM at the baseline and reports the peak above it', () => {
    const rss = process.memoryUsage.rss();
    const proc = fakeProc(
      `Name:\tnode\nVmHWM:\t${Math.ceil((rss + 8 * 1024 ** 2) / 1024) + 1024} kB\n`,
    );
    const meter = new MemoryMeter(4 * GIB, proc);
    expect(proc.writes).toEqual(['/proc/self/clear_refs=5']);
    const result = meter.result();
    expect(result.rssSource).toBe('vmhwm');
    expect(result.rssPeak).toBeGreaterThan(0);
  });

  it('Q-032 falls back to the lifetime maximum where clear_refs cannot be written', () => {
    const meter = new MemoryMeter(64 * GIB, fakeProc('VmHWM:\t1 kB', false));
    expect(meter.result().rssSource).toBe('maxrss');
  });

  it('Q-032 falls back to the lifetime maximum where /proc/self/status has no VmHWM', () => {
    expect(new MemoryMeter(64 * GIB, fakeProc('Name:\tnode')).result().rssSource).toBe('maxrss');
    expect(new MemoryMeter(64 * GIB, fakeProc(new Error('ENOENT'))).result().rssSource).toBe(
      'maxrss',
    );
  });

  it('Q-032 a resident set over the cap fails the run', () => {
    const meter = new MemoryMeter(1024, fakeProc('Name:\tnode'));
    expect(() => meter.sample()).toThrow(/passed the cap/);
  });

  it('Q-032 a high-water mark over the cap fails the run', () => {
    const rss = process.memoryUsage.rss();
    const meter = new MemoryMeter(
      rss + 64 * 1024 ** 2,
      fakeProc(`VmHWM:\t${4 * 1024 * 1024 * 1024} kB`),
    );
    expect(() => meter.result()).toThrow(/Peak resident set size/);
  });
});
