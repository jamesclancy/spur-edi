// Shared test data: a machine and a fake child launcher, so runner and report tests need no child
// processes.
import type { ChildLauncher, ChildRun } from '../src/runner.ts';
import type { Machine } from '../src/schema.ts';

export const ARM_MACHINE: Machine = {
  arch: 'arm64',
  platform: 'linux',
  cpuModel: 'Neoverse-N1',
  cores: 2,
  totalMemoryBytes: 8 * 1024 ** 3,
  nodeVersion: 'v24.0.0',
  loadAverage: [0.5, 0.4, 0.3],
};

export const X64_MACHINE: Machine = { ...ARM_MACHINE, arch: 'x64', cpuModel: 'Test CPU' };

export const fixedClock = (): Date => new Date('2026-12-22T09:00:00Z');

/** A launcher that answers every run from its spec, and records the runs. */
export function fakeLauncher(): ChildLauncher & { runs: ChildRun[] } {
  const runs: ChildRun[] = [];
  const launch = ((run: ChildRun) => {
    runs.push(run);
    const { codec, operation } = run.spec;
    const documents =
      codec === 'edifact' || codec === 'x12' ? 100 : operation === 'serialize' ? null : 1;
    return {
      codec,
      operation,
      bytes: 1_000_000,
      documents,
      records: operation === 'tokenize' ? 5000 : null,
      issues: 0,
      complete: true,
      times: [100, 200, 150],
      memory: {
        rssPeak: 2_000_000,
        rssSource: 'vmhwm' as const,
        heapPeak: 1_500_000,
        baselineRss: 50_000_000,
        baselineHeap: 10_000_000,
      },
    };
  }) as ChildLauncher & { runs: ChildRun[] };
  launch.runs = runs;
  return launch;
}
