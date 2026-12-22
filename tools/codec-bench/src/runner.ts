// The benchmark runner (WP-113): generates the seeded inputs, starts one child process per codec
// and operation under the memory cap (V8 heap limit set, and the run fails past the cap in
// resident set size; Q-032), and collects the results into one JSON document. Runs are sequential,
// so they do not compete with each other for the machine.
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ChildSpec } from './child.ts';
import { systemClock } from './clock.ts';
import { g1Evidence } from './g1.ts';
import { generateInput } from './generate.ts';
import { machineInfo } from './machine.ts';
import {
  type BenchConfigInput,
  type BenchResult,
  benchConfigSchema,
  type ChildResult,
  type Codec,
  childResultSchema,
  type Machine,
  type Operation,
  type Profile,
  type RunResult,
  SCAN_CODECS,
} from './schema.ts';

const MIB = 1024 * 1024;
const MB = 1_000_000;

/** Size of the warm-up input each child runs once before it is measured. */
export const WARMUP_BYTES = 64 * 1024;

/** Codecs REQ-GRM-005 bounds to four times the file size. */
export const MEMORY_BOUND_CODECS: ReadonlySet<Codec> = new Set(['edifact', 'x12', 'csv', 'fixed']);

const extension = import.meta.url.endsWith('.ts') ? '.ts' : '.js';
const CHILD = fileURLToPath(new URL(`./cli/child${extension}`, import.meta.url));

export interface ChildRun {
  readonly spec: ChildSpec;
  /** V8 old space limit of the child. */
  readonly heapLimitMiB: number;
  /** V8 semi-space limit of the child; V8's default when unset. */
  readonly semiSpaceMiB?: number | undefined;
  /**
   * False runs the child with `--no-concurrent-marking`. Concurrent marking lets the heap grow
   * while a background thread marks, by as much as the run allocates before marking ends: on a
   * small heap that is a random 10 to 15 MiB of resident set in about one run in three, which
   * swamps a peak of a few MiB. Without it the peak is what the run itself keeps.
   */
  readonly concurrentMarking?: boolean | undefined;
}

/** Starts a child process for `run` and returns its validated result. */
export type ChildLauncher = (run: ChildRun) => ChildResult;

/** Runs the child as a fresh node process with `--expose-gc`, the heap limit and the GC flags. */
export const launchChild: ChildLauncher = ({
  spec,
  heapLimitMiB,
  semiSpaceMiB,
  concurrentMarking,
}) => {
  const env = { ...process.env };
  delete env.NODE_OPTIONS;
  const done = spawnSync(
    process.execPath,
    [
      '--expose-gc',
      `--max-old-space-size=${heapLimitMiB}`,
      ...(semiSpaceMiB === undefined ? [] : [`--max-semi-space-size=${semiSpaceMiB}`]),
      ...(concurrentMarking === false ? ['--no-concurrent-marking'] : []),
      CHILD,
      JSON.stringify(spec),
    ],
    { encoding: 'utf8', env, maxBuffer: 16 * MIB },
  );
  if (done.status !== 0) {
    const reason = done.error?.message ?? done.stderr.slice(-4000);
    throw new Error(
      `The ${spec.codec} ${spec.operation} run failed (status ${done.status}): ${reason}`,
    );
  }
  return childResultSchema.parse(JSON.parse(done.stdout));
};

export interface RunnerDeps {
  readonly launch?: ChildLauncher;
  readonly clock?: () => Date;
  readonly machine?: () => Machine;
  /** Progress lines; silent by default. */
  readonly log?: (line: string) => void;
}

const median = (values: readonly number[]): number => {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? (sorted[mid] as number)
    : ((sorted[mid - 1] as number) + (sorted[mid] as number)) / 2;
};

const round = (n: number, digits = 2): number => Math.round(n * 10 ** digits) / 10 ** digits;

/** A run result from a child result and the input it ran on. */
export function toRunResult(
  child: ChildResult,
  o: {
    profile: Profile;
    inputBytes: number;
    memoryCapMiB: number;
    heapLimitMiB: number;
    semiSpaceMiB?: number | undefined;
  },
): RunResult {
  const medianMs = median(child.times);
  const seconds = Math.max(medianMs, 1e-3) / 1000;
  const perDocument = child.documents !== null && SCAN_CODECS.has(child.codec);
  return {
    ...child,
    profile: o.profile,
    inputBytes: o.inputBytes,
    medianMs: round(medianMs, 3),
    mbPerSecond: round(child.bytes / MB / seconds),
    documentsPerSecond: perDocument ? round((child.documents as number) / seconds, 1) : null,
    peakToInput: round(child.memory.rssPeak / Math.max(o.inputBytes, 1), 3),
    cap: {
      memoryCapMiB: o.memoryCapMiB,
      heapLimitMiB: o.heapLimitMiB,
      semiSpaceMiB: o.semiSpaceMiB ?? null,
    },
  };
}

/**
 * V8 semi-space limit of a memory run, as in the WP-117 peak tests: record tokens die young, and
 * V8's default young generation (up to 16 MiB a semi-space) would add its own size to the peak.
 */
export const MEMORY_RUN_SEMI_SPACE_MIB = 1;

/** V8 heap headroom of a memory run above three times its input: the process baseline. */
export const MEMORY_RUN_HEADROOM_MIB = 64;

/**
 * The V8 heap limit of a memory run: three times the input plus the headroom, under the cap. The
 * input bytes live outside the heap and make the fourth time (REQ-GRM-005). Without it V8 collects
 * garbage lazily below its 1,024 MiB limit, and the peak would show uncollected garbage rather than
 * what tokenizing needs.
 */
export function memoryRunHeapLimit(bytes: number, capMiB: number): number {
  return Math.min(capMiB, Math.ceil((3 * bytes) / MIB) + MEMORY_RUN_HEADROOM_MIB);
}

interface Inputs {
  readonly path: string;
  readonly warmupPath: string;
  readonly bytes: number;
}

/** Runs the benchmark described by `input` and returns its result. */
export function runBenchmark(input: BenchConfigInput = {}, deps: RunnerDeps = {}): BenchResult {
  const config = benchConfigSchema.parse(input);
  const launch = deps.launch ?? launchChild;
  const log = deps.log ?? (() => {});
  const startedAt = (deps.clock ?? systemClock)().toISOString();
  const machine = (deps.machine ?? machineInfo)();
  const dir = mkdtempSync(join(config.workDir ?? tmpdir(), 'spur-codec-bench-'));
  const capBytes = config.memoryCapMiB * MIB;
  const write = (codec: Codec, profile: Profile, bytes: number): Inputs => {
    const generated = generateInput(codec, { seed: config.seed, bytes, profile });
    const path = join(dir, `${codec}-${profile}-${bytes}.input`);
    writeFileSync(path, generated.bytes);
    const warmupPath = join(dir, `${codec}-${profile}-warmup.input`);
    writeFileSync(
      warmupPath,
      generateInput(codec, { seed: config.seed, bytes: WARMUP_BYTES, profile }).bytes,
    );
    return { path, warmupPath, bytes: generated.bytes.length };
  };
  const measure = (
    codec: Codec,
    operation: Operation,
    profile: Profile,
    inputs: Inputs,
    iterations: number,
    heapLimitMiB = config.memoryCapMiB,
    semiSpaceMiB?: number,
  ): RunResult => {
    log(`${codec} ${operation} (${profile}, ${inputs.bytes} bytes)`);
    const child = launch({
      spec: {
        codec,
        operation,
        inputPath: inputs.path,
        warmupPath: inputs.warmupPath,
        iterations,
        capBytes,
      },
      heapLimitMiB,
      semiSpaceMiB,
    });
    return toRunResult(child, {
      profile,
      inputBytes: inputs.bytes,
      memoryCapMiB: config.memoryCapMiB,
      heapLimitMiB,
      semiSpaceMiB,
    });
  };
  try {
    const runs: RunResult[] = [];
    for (const codec of config.codecs) {
      const inputs = write(codec, 'orders', config.bytes);
      for (const operation of config.operations) {
        if (operation === 'scan' && !SCAN_CODECS.has(codec)) continue;
        runs.push(measure(codec, operation, 'orders', inputs, config.iterations));
      }
    }
    const memoryRuns: RunResult[] = [];
    if (config.memoryRunBytes > 0) {
      for (const codec of config.codecs.filter((c) => MEMORY_BOUND_CODECS.has(c))) {
        // EDI also runs on 5 KB documents of short segments, which show where one tokenize stops
        // at the node bound and the engine needs REQ-ENG-008 chunking.
        const profiles: Profile[] = SCAN_CODECS.has(codec) ? ['bulk', 'orders'] : ['bulk'];
        for (const profile of profiles) {
          const inputs = write(codec, profile, config.memoryRunBytes);
          const heapLimitMiB = memoryRunHeapLimit(inputs.bytes, config.memoryCapMiB);
          memoryRuns.push(
            measure(codec, 'tokenize', profile, inputs, 1, heapLimitMiB, MEMORY_RUN_SEMI_SPACE_MIB),
          );
        }
      }
    }
    const { workDir: _, ...recorded } = config;
    return {
      schemaVersion: 1,
      startedAt,
      machine,
      config: recorded,
      runs,
      memoryRuns,
      g1: g1Evidence(machine, [...runs, ...memoryRuns]),
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
