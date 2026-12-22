// The report and the G1 evidence rule (WP-113 AC4, AC8, Q-032).
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { g1Evidence } from '../src/g1.ts';
import { machineInfo } from '../src/machine.ts';
import { renderReport } from '../src/report.ts';
import { runBenchmark, toRunResult } from '../src/runner.ts';
import type { BenchResult, RunResult } from '../src/schema.ts';
import { ARM_MACHINE, fakeLauncher, fixedClock, X64_MACHINE } from './fixtures.ts';

const workDir = mkdtempSync(join(tmpdir(), 'spur-codec-bench-report-'));
afterAll(() => rmSync(workDir, { recursive: true, force: true }));

const bench = (machine = ARM_MACHINE, memoryCapMiB = 1024): BenchResult =>
  runBenchmark(
    { bytes: 20_000, memoryRunBytes: 30_000, memoryCapMiB, workDir },
    { launch: fakeLauncher(), clock: fixedClock, machine: () => machine },
  );

describe('G1 evidence', () => {
  it('Q-032 AC8 accepts an arm64 run with every process capped at 1,024 MiB', () => {
    const result = bench();
    expect(result.g1).toEqual({ evidence: true, reasons: [] });
    expect(renderReport(result)).toContain('**G1 evidence: yes.**');
  });

  it('Q-032 AC8 rejects a run on another architecture', () => {
    const result = bench(X64_MACHINE);
    expect(result.g1).toEqual({ evidence: false, reasons: ['The architecture is x64, not arm64'] });
    expect(renderReport(result)).toContain(
      '**G1 evidence: no.** Not G1 evidence: The architecture is x64, not arm64',
    );
  });

  it('Q-032 AC8 rejects an arm64 run under another memory cap', () => {
    const result = bench(ARM_MACHINE, 2048);
    expect(result.g1.evidence).toBe(false);
    expect(result.g1.reasons).toEqual(['26 of 26 runs were not capped at 1024 MiB']);
  });

  it('Q-032 AC8 rejects a run with nothing measured, and one with a single uncapped run', () => {
    expect(g1Evidence(ARM_MACHINE, [])).toEqual({
      evidence: false,
      reasons: ['No run was measured'],
    });
    const [run] = bench().runs as [RunResult];
    const uncapped = { ...run, cap: { ...run.cap, memoryCapMiB: 4096 } };
    expect(g1Evidence(ARM_MACHINE, [run, uncapped]).reasons).toEqual([
      '1 of 2 runs were not capped at 1024 MiB',
    ]);
  });
});

describe('report', () => {
  const result = bench(X64_MACHINE);
  const report = renderReport(result);

  it('REQ-GRM-014 AC4 lists per codec MB per second and peak memory for parse and serialize', () => {
    for (const codec of ['edifact', 'x12', 'csv', 'fixed', 'json', 'xml']) {
      expect(report).toMatch(
        new RegExp(`\\| ${codec} \\| parse \\| [\\d.]+ \\| 6\\.7 \\| [-\\d.]+ \\| 1\\.9 \\|`),
      );
      expect(report).toMatch(new RegExp(`\\| ${codec} \\| serialize \\| [\\d.]+ \\| 6\\.7 \\|`));
    }
    expect(report).toContain(
      '| Codec | Operation | Input MiB | MB/s | Documents/s | Peak RSS MiB |',
    );
  });

  it('REQ-GRM-014 AC4 gives documents per second for the 5 KB EDIFACT ORDERS messages', () => {
    expect(report).toContain('## 5 KB EDIFACT ORDERS messages');
    expect(report).toContain('| parse | 100 | 666.7 | 6.7 |');
  });

  it('REQ-GRM-014 AC4 AC8 states the machine, the architecture and the memory cap', () => {
    expect(report).toContain('| Architecture | x64 |');
    expect(report).toContain('| CPU | Test CPU |');
    expect(report).toContain('| Cores | 2 |');
    expect(report).toContain('| Memory | 8192.0 MiB |');
    expect(report).toContain('| Node | v24.0.0 |');
    expect(report).toContain('| Date (UTC) | 2026-12-22T09:00:00.000Z |');
    expect(report).toContain('1024 MiB (V8 heap limit 1024 MiB)');
    expect(report).toContain('1024 MiB (V8 heap limit 65 MiB, semi-space 1 MiB)');
    expect(result.machine.arch).toBe('x64');
    expect(result.runs.every((r) => r.cap.memoryCapMiB === 1024)).toBe(true);
  });

  it('REQ-GRM-005 lists the memory runs against the four times bound', () => {
    expect(report).toContain('| edifact | bulk | 0.0 | 5000 | 1.9 | 39.49 | no | yes |');
  });

  it('REQ-GRM-014 says when there is no EDIFACT run, no memory run, and the Lambda memory', () => {
    const none = runBenchmark(
      { codecs: ['csv'], operations: ['tokenize'], bytes: 20_000, memoryRunBytes: 0, workDir },
      {
        launch: fakeLauncher(),
        clock: fixedClock,
        machine: () => ({ ...X64_MACHINE, lambdaMemoryMb: 1024 }),
      },
    );
    const text = renderReport(none);
    expect(text).toContain('No EDIFACT run.');
    expect(text).toContain('No memory run.');
    expect(text).toContain('| Lambda memory | 1024 MB |');
  });

  it('REQ-GRM-014 marks a run that stopped at the node bound as not complete', () => {
    const [run] = result.runs as [RunResult];
    const stopped = toRunResult(
      { ...run, complete: false },
      { profile: 'orders', inputBytes: 10, memoryCapMiB: 1024, heapLimitMiB: 1024 },
    );
    expect(
      renderReport({ ...result, runs: [stopped], memoryRuns: [{ ...stopped, records: null }] }),
    ).toMatch(/\| no \|\n/);
  });
});

describe('machine', () => {
  it('Q-032 AC8 records this machine, and the Lambda memory when on Lambda', () => {
    const here = machineInfo({});
    expect(here.arch).toBe(process.arch);
    expect(here.nodeVersion).toBe(process.version);
    expect(here.cores).toBeGreaterThan(0);
    expect(here).not.toHaveProperty('lambdaMemoryMb');
    expect(machineInfo({ AWS_LAMBDA_FUNCTION_MEMORY_SIZE: '1024' }).lambdaMemoryMb).toBe(1024);
    expect(machineInfo({ AWS_LAMBDA_FUNCTION_MEMORY_SIZE: 'x' })).not.toHaveProperty(
      'lambdaMemoryMb',
    );
  });
});
