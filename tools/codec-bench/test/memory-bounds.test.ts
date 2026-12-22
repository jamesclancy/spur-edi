// Peak memory at the NFR-06 file size, each run in a fresh child process (WP-113 AC2, AC3). Peak
// memory is the resident set high-water mark (Linux VmHWM, reset at the baseline taken before the
// input is read; elsewhere the lifetime maximum, an upper bound), so it counts the input bytes,
// every copy and every buffer outside the V8 heap.
// Nothing here measures time: on a CI runner about five times slower these runs only take longer,
// and the timeouts allow for that.
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { generateInput } from '../src/generate.ts';
import {
  launchChild,
  MEMORY_RUN_SEMI_SPACE_MIB,
  memoryRunHeapLimit,
  WARMUP_BYTES,
} from '../src/runner.ts';
import { type Codec, G1_MEMORY_CAP_MIB, type Operation, type Profile } from '../src/schema.ts';

const MIB = 1024 * 1024;
/** NFR-06: up to 50 MB per file; 50 MiB is a little more. */
const FILE_BYTES = 50 * MIB;
const CAP_BYTES = G1_MEMORY_CAP_MIB * MIB;

const dir = mkdtempSync(join(tmpdir(), 'spur-codec-bench-memory-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

/** Writes the seeded input and its warm-up input; returns their paths and the input. */
function inputs(codec: Codec, profile: Profile) {
  const generated = generateInput(codec, { seed: 113, bytes: FILE_BYTES, profile });
  const inputPath = join(dir, `${codec}-${profile}.input`);
  const warmupPath = join(dir, `${codec}-${profile}-warmup.input`);
  writeFileSync(inputPath, generated.bytes);
  writeFileSync(
    warmupPath,
    generateInput(codec, { seed: 113, bytes: WARMUP_BYTES, profile }).bytes,
  );
  return { generated, inputPath, warmupPath };
}

function run(
  codec: Codec,
  operation: Operation,
  files: ReturnType<typeof inputs>,
  heapLimitMiB: number,
  steady: { inputInBaseline: true; concurrentMarking: false } | undefined = undefined,
) {
  const { inputPath, warmupPath } = files;
  return launchChild({
    spec: {
      codec,
      operation,
      inputPath,
      warmupPath,
      iterations: 1,
      capBytes: CAP_BYTES,
      ...(steady === undefined ? {} : { inputInBaseline: steady.inputInBaseline }),
    },
    heapLimitMiB,
    semiSpaceMiB: MEMORY_RUN_SEMI_SPACE_MIB,
    concurrentMarking: steady?.concurrentMarking,
  });
}

describe('REQ-GRM-005 peak memory of a full tokenize', { timeout: 600_000 }, () => {
  it.each(['edifact', 'x12', 'csv', 'fixed'] as const)(
    'REQ-GRM-005 NFR-06 AC3 %s: a 50 MiB file reads in full under four times its size at peak',
    (codec) => {
      // The `bulk` profile keeps the record count inside the tree contract's node bound, so the
      // whole file is read in one tokenize; `complete` and the record count prove it.
      const files = inputs(codec, 'bulk');
      const size = files.generated.bytes.length;
      const result = run(codec, 'tokenize', files, memoryRunHeapLimit(size, G1_MEMORY_CAP_MIB));
      expect(result.complete).toBe(true);
      expect(result.records).toBe(files.generated.records);
      expect(result.issues).toBe(0);
      expect(result.memory.rssPeak / size).toBeLessThan(4);
    },
  );
});

describe('REQ-ENG-008 the envelope scan builds no trees', { timeout: 600_000 }, () => {
  /**
   * Memory the scan of a 50 MiB file may use besides the input bytes: the envelope entries of its
   * documents (a few dozen bytes each), the envelope segments decoded one at a time and the young
   * generation. It does not grow with the file; it measures 1 to 5 MiB, and 16 MiB leaves room for
   * allocator slack.
   */
  const SCAN_BOUND = 16 * MIB;
  /** V8 heap limit of the scan run: the process baseline (about 20 MiB) plus the bound. */
  const SCAN_HEAP_LIMIT_MIB = 64;
  /**
   * The scan's own growth, measured steadily: the input is read before the baseline, so the input
   * buffer cannot reuse memory resident at the baseline and hide growth below the input size, and
   * concurrent marking is off, so a background mark cannot let the heap grow by a random 10 to 15
   * MiB (it did on CI: 18.7 MiB once against this bound).
   */
  const STEADY = { inputInBaseline: true, concurrentMarking: false } as const;

  it('REQ-ENG-008 NFR-06 AC2 a 50 MiB EDIFACT file of over 500 documents scans within a fixed bound, far below a full parse', () => {
    const files = inputs('edifact', 'orders');
    const size = files.generated.bytes.length;
    expect(files.generated.documents).toBeGreaterThan(500);
    const scan = run('edifact', 'scan', files, SCAN_HEAP_LIMIT_MIB, STEADY);
    expect(scan.documents).toBe(files.generated.documents);
    const scanGrowth = scan.memory.rssPeak;
    expect(scanGrowth).toBeLessThan(SCAN_BOUND);
    expect(scan.memory.heapPeak).toBeLessThan(SCAN_BOUND);
    // The full parse is measured as AC3 measures it, input bytes included, then less the input.
    const parse = run('edifact', 'parse', files, G1_MEMORY_CAP_MIB);
    const parseGrowth = parse.memory.rssPeak - size;
    expect(Math.max(scanGrowth, MIB) * 4).toBeLessThan(parseGrowth);
  });
});
