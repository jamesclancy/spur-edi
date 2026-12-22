// The runner (WP-113): every codec and operation in its own capped child process, the memory runs
// for the four REQ-GRM-005 codecs, and a smoke run of the real benchmark with tiny inputs.
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { generateInput } from '../src/generate.ts';
import { renderReport } from '../src/report.ts';
import {
  launchChild,
  MEMORY_RUN_SEMI_SPACE_MIB,
  memoryRunHeapLimit,
  runBenchmark,
  toRunResult,
} from '../src/runner.ts';
import { benchResultSchema, CODECS, G1_MEMORY_CAP_MIB } from '../src/schema.ts';
import { fakeLauncher, fixedClock, X64_MACHINE } from './fixtures.ts';

const MIB = 1024 * 1024;
const workDir = mkdtempSync(join(tmpdir(), 'spur-codec-bench-runner-'));
afterAll(() => rmSync(workDir, { recursive: true, force: true }));

describe('runner with a fake launcher', () => {
  it('REQ-GRM-014 Q-032 runs every codec and operation capped at 1,024 MiB, scan only where there is one', () => {
    const launch = fakeLauncher();
    const result = runBenchmark(
      { bytes: 20_000, memoryRunBytes: 30_000, workDir },
      { launch, clock: fixedClock, machine: () => X64_MACHINE },
    );
    expect(benchResultSchema.parse(result)).toEqual(result);
    expect(result.runs.map((r) => `${r.codec}:${r.operation}`)).toEqual(
      CODECS.flatMap((codec) =>
        ['tokenize', 'parse', 'serialize', 'scan']
          .filter((op) => op !== 'scan' || codec === 'edifact' || codec === 'x12')
          .map((op) => `${codec}:${op}`),
      ),
    );
    expect(result.memoryRuns.map((r) => [r.codec, r.operation, r.profile])).toEqual([
      ['edifact', 'tokenize', 'bulk'],
      ['edifact', 'tokenize', 'orders'],
      ['x12', 'tokenize', 'bulk'],
      ['x12', 'tokenize', 'orders'],
      ['csv', 'tokenize', 'bulk'],
      ['fixed', 'tokenize', 'bulk'],
    ]);
    expect(launch.runs.every((r) => r.spec.capBytes === G1_MEMORY_CAP_MIB * MIB)).toBe(true);
    const memory = launch.runs.filter((r) => r.semiSpaceMiB !== undefined);
    expect(memory).toHaveLength(6);
    expect(memory.every((r) => r.semiSpaceMiB === MEMORY_RUN_SEMI_SPACE_MIB)).toBe(true);
    expect(result.startedAt).toBe('2026-12-22T09:00:00.000Z');
    expect(result.config).not.toHaveProperty('workDir');
    // The generated inputs are removed afterwards.
    expect(readdirSync(workDir)).toEqual([]);
  });

  it('REQ-GRM-014 leaves the memory runs out when their size is 0, and logs progress', () => {
    const lines: string[] = [];
    const result = runBenchmark(
      { codecs: ['csv'], operations: ['tokenize'], bytes: 20_000, memoryRunBytes: 0, workDir },
      {
        launch: fakeLauncher(),
        clock: fixedClock,
        machine: () => X64_MACHINE,
        log: (l) => lines.push(l),
      },
    );
    expect(result.memoryRuns).toEqual([]);
    expect(lines).toEqual([expect.stringMatching(/^csv tokenize \(orders, \d+ bytes\)$/)]);
  });

  it('REQ-GRM-014 rejects an invalid configuration', () => {
    expect(() =>
      runBenchmark({ codecs: ['cobol' as 'csv'] }, { launch: fakeLauncher() }),
    ).toThrow();
    expect(() => runBenchmark({ iterations: 0 }, { launch: fakeLauncher() })).toThrow();
  });

  it('REQ-GRM-014 removes the inputs when a run fails', () => {
    const failing = () => {
      throw new Error('child failed');
    };
    expect(() =>
      runBenchmark({ codecs: ['csv'], bytes: 20_000, workDir }, { launch: failing }),
    ).toThrow('child failed');
    expect(readdirSync(workDir)).toEqual([]);
  });
});

describe('run results', () => {
  const child = fakeLauncher()({
    spec: {
      codec: 'edifact',
      operation: 'parse',
      inputPath: 'in',
      warmupPath: 'w',
      iterations: 3,
      capBytes: 1,
    },
    heapLimitMiB: 1024,
  });

  it('REQ-GRM-014 MB per second and documents per second come from the median time', () => {
    const run = toRunResult(child, {
      profile: 'orders',
      inputBytes: 1_000_000,
      memoryCapMiB: 1024,
      heapLimitMiB: 1024,
    });
    expect(run.medianMs).toBe(150);
    expect(run.mbPerSecond).toBe(6.67);
    expect(run.documentsPerSecond).toBe(666.7);
    expect(run.peakToInput).toBe(2);
    expect(run.cap).toEqual({ memoryCapMiB: 1024, heapLimitMiB: 1024, semiSpaceMiB: null });
  });

  it('REQ-GRM-014 an even number of times takes the mean of the middle two; flat codecs have no documents per second', () => {
    const run = toRunResult(
      { ...child, codec: 'csv', times: [10, 30, 20, 40] },
      { profile: 'orders', inputBytes: 0, memoryCapMiB: 1024, heapLimitMiB: 64, semiSpaceMiB: 1 },
    );
    expect(run.medianMs).toBe(25);
    expect(run.documentsPerSecond).toBeNull();
    expect(run.cap.semiSpaceMiB).toBe(1);
  });

  it('REQ-GRM-005 the memory run heap limit is three times the input plus headroom, under the cap', () => {
    expect(memoryRunHeapLimit(50 * MIB, 1024)).toBe(214);
    expect(memoryRunHeapLimit(500 * MIB, 1024)).toBe(1024);
  });
});

describe('real child processes', { timeout: 300_000 }, () => {
  it('REQ-GRM-014 AC4 smoke run: every codec measured in capped child processes, report written', () => {
    const result = runBenchmark({ bytes: 16 * 1024, iterations: 1, memoryRunBytes: 0, workDir });
    expect(benchResultSchema.parse(result)).toEqual(result);
    expect(result.runs).toHaveLength(20);
    for (const run of result.runs) {
      expect(run.complete).toBe(true);
      expect(run.mbPerSecond).toBeGreaterThan(0);
      expect(run.cap).toEqual({ memoryCapMiB: 1024, heapLimitMiB: 1024, semiSpaceMiB: null });
    }
    const report = renderReport(result);
    for (const codec of CODECS) expect(report).toContain(`| ${codec} | parse |`);
    expect(report).toContain(result.machine.cpuModel);
  });

  it('REQ-ENG-008 AC2 a child with the input in its baseline reports the growth of the operation alone', () => {
    const write = (name: string, bytes: number) => {
      const path = join(workDir, name);
      writeFileSync(path, generateInput('edifact', { seed: 113, bytes, profile: 'orders' }).bytes);
      return path;
    };
    const inputPath = write('baseline.input', 16 * MIB);
    const warmupPath = write('baseline-warmup.input', 64 * 1024);
    const scan = (inputInBaseline: boolean) =>
      launchChild({
        spec: {
          codec: 'edifact',
          operation: 'scan',
          inputPath,
          warmupPath,
          iterations: 1,
          capBytes: 1024 * MIB,
          inputInBaseline,
        },
        heapLimitMiB: 64,
        semiSpaceMiB: MEMORY_RUN_SEMI_SPACE_MIB,
        concurrentMarking: false,
      });
    // The input buffer is external memory: counted after a baseline taken before the read only.
    expect(scan(false).memory.heapPeak).toBeGreaterThan(16 * MIB);
    expect(scan(true).memory.heapPeak).toBeLessThan(8 * MIB);
  });

  it('REQ-GRM-014 a failing child reports its error', () => {
    expect(() =>
      launchChild({
        spec: {
          codec: 'csv',
          operation: 'tokenize',
          inputPath: join(workDir, 'missing.input'),
          warmupPath: join(workDir, 'missing.input'),
          iterations: 1,
          capBytes: 1024 * MIB,
        },
        heapLimitMiB: 256,
      }),
    ).toThrow(/The csv tokenize run failed \(status 1\).*ENOENT/s);
    expect(existsSync(join(workDir, 'missing.input'))).toBe(false);
  });
});
