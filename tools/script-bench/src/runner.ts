// The benchmark runner (WP-207): starts the measured process (a child process under the memory
// cap: V8 heap limit set, and the run fails past the cap in resident set size; Q-229, Q-032),
// and turns its result into the report JSON: the REQ-SCR-014 verdict, the per-phase breakdown and
// the G2 evidence flag.
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { systemClock } from './clock.ts';
import { type CapKind, g2Evidence } from './evidence.ts';
import { machineInfo } from './machine.ts';
import {
  type BenchConfig,
  type BenchConfigInput,
  type BenchResult,
  BUDGET_MS,
  benchConfigSchema,
  type ChildResult,
  childResultSchema,
  type Machine,
} from './schema.ts';

const extension = import.meta.url.endsWith('.ts') ? '.ts' : '.js';
const CHILD = fileURLToPath(new URL(`./cli/child${extension}`, import.meta.url));

/** Runs one measurement and says how its process was capped. */
export type Launcher = (config: BenchConfig) => Promise<{ result: ChildResult; cappedBy: CapKind }>;

/** A fresh node process with `--max-old-space-size` at the cap. */
export const launchChild: Launcher = async (config) => {
  const env = { ...process.env };
  delete env.NODE_OPTIONS;
  const done = spawnSync(
    process.execPath,
    [`--max-old-space-size=${config.memoryCapMiB}`, CHILD, JSON.stringify(config)],
    { encoding: 'utf8', env, maxBuffer: 16 * 1024 * 1024 },
  );
  if (done.status !== 0) {
    throw new Error(`The measured process failed (exit ${done.status}): ${done.stderr.trim()}`);
  }
  return { result: childResultSchema.parse(JSON.parse(done.stdout)), cappedBy: 'child-process' };
};

export interface RunnerDeps {
  launch?: Launcher;
  machine?: Machine;
  now?: () => Date;
}

const round = (ms: number): number => Math.round(ms * 100) / 100;

/** The per-phase estimate of the section 10 run at p50 (scenario differences, see mappings.ts). */
export function breakdown(result: ChildResult): BenchResult['breakdown'] {
  const s = result.scenarios;
  const fixedMs = s.fixed.p50Ms;
  const inputMs = s.input.p50Ms - fixedMs;
  const pathLookupsMs = s.reads.p50Ms - s.input.p50Ms;
  const treeWritesMs = s.writes.p50Ms - s.input.p50Ms;
  return {
    openMs: result.openMs,
    fixedMs: round(fixedMs),
    inputMs: round(inputMs),
    pathLookupsMs: round(pathLookupsMs),
    treeWritesMs: round(treeWritesMs),
    restMs: round(s.section10.p50Ms - fixedMs - inputMs - pathLookupsMs - treeWritesMs),
    serialiseMs: result.host.serialise.p50Ms,
  };
}

export async function runBenchmark(
  input: BenchConfigInput = {},
  deps: RunnerDeps = {},
): Promise<BenchResult> {
  const config = benchConfigSchema.parse(input);
  const machine = deps.machine ?? machineInfo();
  const { result, cappedBy } = await (deps.launch ?? launchChild)(config);
  const p95Ms = result.scenarios.section10.p95Ms;
  return {
    generatedAt: (deps.now ?? systemClock)().toISOString(),
    config,
    machine,
    runtime: 'quickjs (quickjs-emscripten 0.32, asyncify release, worker thread per session)',
    memoryCapMiB: config.memoryCapMiB,
    cappedBy,
    result,
    budget: { budgetMs: BUDGET_MS, p95Ms, met: p95Ms < BUDGET_MS },
    breakdown: breakdown(result),
    g2: g2Evidence(machine, config, result, cappedBy),
  };
}
