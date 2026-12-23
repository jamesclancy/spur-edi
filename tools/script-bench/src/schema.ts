// The benchmark's configuration and result (WP-207 AC7 to AC9). The JSON written by the CLI and
// returned by the Lambda handler is `BenchResult`, validated with Zod at both ends.
import { z } from 'zod';

/** REQ-SCR-014: warm time per document a 1,000-line ORDERS to JSON mapping must stay under. */
export const BUDGET_MS = 300;
/** Q-229, Q-032: every measured process is capped at the 1,024 MB of the arm64 Lambda. */
export const G2_MEMORY_CAP_MIB = 1024;

export const benchConfigSchema = z.strictObject({
  /** Seed of the generated ORDERS message (AC10). */
  seed: z.number().int().nonnegative().default(207),
  /** Order lines in the measured message (Q-229: 1,000). */
  lines: z.number().int().min(1).max(100_000).default(1_000),
  /** Runs of each scenario before measuring, on the same warm session. */
  warmup: z.number().int().nonnegative().default(5),
  /** Measured runs of each scenario. */
  iterations: z.number().int().min(1).default(50),
  /** The memory cap of each measured process, in MiB. */
  memoryCapMiB: z.number().int().min(64).default(G2_MEMORY_CAP_MIB),
});
export type BenchConfigInput = z.input<typeof benchConfigSchema>;
export type BenchConfig = z.output<typeof benchConfigSchema>;

export const statsSchema = z.strictObject({
  runs: z.number().int(),
  p50Ms: z.number(),
  p95Ms: z.number(),
  maxMs: z.number(),
});
export type Stats = z.infer<typeof statsSchema>;

/** The scenarios one measured process runs; see `mappings.ts`. */
export const SCENARIOS = ['fixed', 'input', 'reads', 'writes', 'section10'] as const;
export const HOST_PHASES = ['parse', 'serialise'] as const;

export const childResultSchema = z.strictObject({
  /** `runtime.open` of the session: starting its worker thread. */
  openMs: z.number(),
  compileMs: z.number(),
  /** Warm `session.run` per scenario. */
  scenarios: z.strictObject(
    Object.fromEntries(SCENARIOS.map((s) => [s, statsSchema])) as Record<
      (typeof SCENARIOS)[number],
      typeof statsSchema
    >,
  ),
  /** Host work outside `session.run`: parsing the EDIFACT input, serialising the JSON output. */
  host: z.strictObject(
    Object.fromEntries(HOST_PHASES.map((s) => [s, statsSchema])) as Record<
      (typeof HOST_PHASES)[number],
      typeof statsSchema
    >,
  ),
  inputBytes: z.number().int(),
  outputBytes: z.number().int(),
  /** The process's peak resident set in bytes: Linux VmHWM, else `maxRSS` (src/memory.ts). */
  peakRssBytes: z.number().int(),
  peakRssSource: z.enum(['vmhwm', 'maxrss']),
  heapLimitMiB: z.number().int(),
});
export type ChildResult = z.infer<typeof childResultSchema>;

export const machineSchema = z.strictObject({
  arch: z.string(),
  platform: z.string(),
  cpuModel: z.string(),
  cores: z.number().int(),
  totalMemoryBytes: z.number(),
  nodeVersion: z.string(),
  loadAverage: z.array(z.number()),
  lambdaMemoryMb: z.number().int().optional(),
});
export type Machine = z.infer<typeof machineSchema>;

export const benchResultSchema = z.strictObject({
  generatedAt: z.string(),
  config: benchConfigSchema,
  machine: machineSchema,
  runtime: z.string(),
  memoryCapMiB: z.number().int(),
  /** How the measured process was capped (Q-229): a child process, a Lambda, or not at all. */
  cappedBy: z.enum(['child-process', 'lambda', 'none']),
  result: childResultSchema,
  budget: z.strictObject({
    budgetMs: z.number(),
    p95Ms: z.number(),
    met: z.boolean(),
  }),
  /** Per-phase estimate of the section 10 run, from the scenario differences (ms at p50). */
  breakdown: z.strictObject({
    openMs: z.number(),
    fixedMs: z.number(),
    inputMs: z.number(),
    pathLookupsMs: z.number(),
    treeWritesMs: z.number(),
    restMs: z.number(),
    serialiseMs: z.number(),
  }),
  g2: z.strictObject({ evidence: z.boolean(), reasons: z.array(z.string()) }),
});
export type BenchResult = z.infer<typeof benchResultSchema>;
