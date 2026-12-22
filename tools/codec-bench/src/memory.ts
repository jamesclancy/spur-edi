// Peak memory of a measured run. The resident set size high-water mark is the true peak: on Linux
// it is VmHWM, reset to the current size at the baseline by writing 5 to /proc/self/clear_refs;
// elsewhere it is the process lifetime maximum (`maxRSS`), still an upper bound of the run's peak.
// The V8 heap plus external memory is sampled while running, as a second, finer view.
import { readFileSync, writeFileSync } from 'node:fs';
import type { MemoryResult } from './schema.ts';

export interface ProcFiles {
  read(path: string): string;
  write(path: string, text: string): void;
}

const procFiles: ProcFiles = {
  read: (path) => readFileSync(path, 'utf8'),
  write: (path, text) => writeFileSync(path, text),
};

/** VmHWM of /proc/self/status in bytes, or undefined when it cannot be read. */
function vmhwm(files: ProcFiles): number | undefined {
  try {
    const match = /^VmHWM:\s+(\d+) kB$/m.exec(files.read('/proc/self/status'));
    return match === null ? undefined : Number(match[1]) * 1024;
  } catch {
    return undefined;
  }
}

const heapAndExternal = (): number => {
  const m = process.memoryUsage();
  return m.heapUsed + m.external;
};

/** Collects garbage twice when the process runs with `--expose-gc`. */
export function collect(): void {
  const gc = (globalThis as { gc?: () => void }).gc;
  gc?.();
  gc?.();
}

export class MemoryMeter {
  readonly #files: ProcFiles;
  readonly #baselineRss: number;
  readonly #baselineHeap: number;
  readonly #baselineHeapAndExternal: number;
  readonly #source: MemoryResult['rssSource'];
  readonly #capBytes: number;
  #heapPeak = 0;

  /**
   * Takes the baseline now, after a garbage collection; `capBytes` is the resident set size the
   * run may not pass (Q-032).
   */
  constructor(capBytes: number, files: ProcFiles = procFiles) {
    this.#files = files;
    this.#capBytes = capBytes;
    collect();
    const usage = process.memoryUsage();
    this.#baselineRss = usage.rss;
    this.#baselineHeap = usage.heapUsed;
    this.#baselineHeapAndExternal = usage.heapUsed + usage.external;
    let reset = false;
    try {
      files.write('/proc/self/clear_refs', '5');
      reset = vmhwm(files) !== undefined;
    } catch {
      reset = false;
    }
    this.#source = reset ? 'vmhwm' : 'maxrss';
  }

  /** Records the heap and external memory in use; throws once the resident set passes the cap. */
  sample(): void {
    this.#heapPeak = Math.max(this.#heapPeak, heapAndExternal() - this.#baselineHeapAndExternal);
    const rss = process.memoryUsage.rss();
    if (rss > this.#capBytes) {
      throw new Error(`Resident set size ${rss} bytes passed the cap of ${this.#capBytes} bytes`);
    }
  }

  /** The peak since the baseline; throws when the resident set high-water mark passed the cap. */
  result(): MemoryResult {
    this.sample();
    const peak =
      this.#source === 'vmhwm' ? (vmhwm(this.#files) ?? 0) : process.resourceUsage().maxRSS * 1024;
    if (peak > this.#capBytes) {
      throw new Error(
        `Peak resident set size ${peak} bytes passed the cap of ${this.#capBytes} bytes`,
      );
    }
    return {
      rssPeak: Math.max(0, peak - this.#baselineRss),
      rssSource: this.#source,
      heapPeak: Math.max(0, Math.round(this.#heapPeak)),
      baselineRss: this.#baselineRss,
      baselineHeap: this.#baselineHeap,
    };
  }
}
