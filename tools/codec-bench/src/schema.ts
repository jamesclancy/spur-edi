// The benchmark's configuration and result shapes, validated with Zod at every boundary: the
// command line, the Lambda event, the child process output (WP-113). The local runner and the
// Lambda handler return the same `BenchResult` (AC5).
import { z } from 'zod';

export const CODECS = ['edifact', 'x12', 'csv', 'fixed', 'json', 'xml'] as const;
export const codecSchema = z.enum(CODECS);
export type Codec = z.infer<typeof codecSchema>;

/** Codecs with an envelope scan (REQ-ENG-008). */
export const SCAN_CODECS: ReadonlySet<Codec> = new Set(['edifact', 'x12']);

/**
 * `tokenize`: the codec alone, every record token read (the REQ-GRM-005 measure). `parse`: tokens
 * and trees, one document at a time where the codec has documents. `serialize`: trees back to
 * bytes. `scan`: the envelope scan.
 */
export const OPERATIONS = ['tokenize', 'parse', 'serialize', 'scan'] as const;
export const operationSchema = z.enum(OPERATIONS);
export type Operation = z.infer<typeof operationSchema>;

/** `orders`: 5 KB documents of short segments. `bulk`: long records, for 50 MB memory runs. */
export const profileSchema = z.enum(['orders', 'bulk']);
export type Profile = z.infer<typeof profileSchema>;

/** The memory cap of a G1 run: the 1,024 MB arm64 Lambda (REQ-GRM-014, Q-032). */
export const G1_MEMORY_CAP_MIB = 1024;

const MIB = 1024 * 1024;

export const benchConfigSchema = z.strictObject({
  /** Seed of every generated input (AC6). */
  seed: z.number().int().min(0).max(0xffff_ffff).default(113),
  codecs: z
    .array(codecSchema)
    .min(1)
    .default([...CODECS]),
  operations: z
    .array(operationSchema)
    .min(1)
    .default([...OPERATIONS]),
  /** Input size of the throughput runs. */
  bytes: z
    .number()
    .int()
    .min(1024)
    .max(64 * MIB)
    .default(4 * MIB),
  /** Measured repetitions per run after the warm-up; the median time is reported. */
  iterations: z.number().int().min(1).max(20).default(3),
  /** Each measured child process is capped at this many MiB (Q-032). */
  memoryCapMiB: z.number().int().min(64).max(16_384).default(G1_MEMORY_CAP_MIB),
  /**
   * Size of the REQ-GRM-005 memory run (tokenize of one `bulk` file per codec with a memory
   * bound); 0 leaves it out.
   */
  memoryRunBytes: z
    .number()
    .int()
    .min(0)
    .max(64 * MIB)
    .default(50 * MIB),
  /** Directory for the generated input files; the system temporary directory by default. */
  workDir: z.string().min(1).optional(),
});
export type BenchConfigInput = z.input<typeof benchConfigSchema>;
export type BenchConfig = z.output<typeof benchConfigSchema>;

/** Peak memory of one child process run, in bytes, above its baseline before the input was read. */
export const memorySchema = z.strictObject({
  /** Peak resident set size above the baseline, the input bytes included. */
  rssPeak: z.number().int().min(0),
  /** `vmhwm`: Linux VmHWM, reset at the baseline. `maxrss`: the process lifetime maximum. */
  rssSource: z.enum(['vmhwm', 'maxrss']),
  /** High-water mark of V8 heap plus external memory above the baseline, sampled while running. */
  heapPeak: z.number().int().min(0),
  /** Resident set size at the baseline. */
  baselineRss: z.number().int().min(0),
  /** V8 heap in use at the baseline. */
  baselineHeap: z.number().int().min(0),
});
export type MemoryResult = z.infer<typeof memorySchema>;

/** What one child process reports. */
export const childResultSchema = z.strictObject({
  codec: codecSchema,
  operation: operationSchema,
  /** Bytes read (tokenize, parse, scan) or written (serialize) per iteration. */
  bytes: z.number().int().min(0),
  documents: z.number().int().min(0).nullable(),
  records: z.number().int().min(0).nullable(),
  issues: z.number().int().min(0),
  /** False when the codec stopped reading early, at its node bound. */
  complete: z.boolean(),
  /** Elapsed milliseconds of each measured iteration. */
  times: z.array(z.number().min(0)).min(1),
  memory: memorySchema,
});
export type ChildResult = z.infer<typeof childResultSchema>;

export const runSchema = childResultSchema.extend({
  profile: profileSchema,
  /** Size of the input file. */
  inputBytes: z.number().int().min(0),
  /** Median of `times`. */
  medianMs: z.number().min(0),
  mbPerSecond: z.number().min(0),
  documentsPerSecond: z.number().min(0).nullable(),
  /** `memory.rssPeak` divided by `inputBytes`. */
  peakToInput: z.number().min(0),
  /** The process limits it ran under. */
  cap: z.strictObject({
    memoryCapMiB: z.number().int(),
    heapLimitMiB: z.number().int(),
    /** V8 semi-space limit; null for V8's default. */
    semiSpaceMiB: z.number().int().nullable(),
  }),
});
export type RunResult = z.infer<typeof runSchema>;

export const machineSchema = z.strictObject({
  arch: z.string(),
  platform: z.string(),
  cpuModel: z.string(),
  cores: z.number().int().min(0),
  totalMemoryBytes: z.number().int().min(0),
  nodeVersion: z.string(),
  /** 1, 5 and 15 minute load averages when the run started. */
  loadAverage: z.array(z.number()).length(3),
  /** Set when running on AWS Lambda: the function's configured memory in MB. */
  lambdaMemoryMb: z.number().int().optional(),
});
export type Machine = z.infer<typeof machineSchema>;

export const g1Schema = z.strictObject({
  /** True only for arm64 with every measured process capped at G1_MEMORY_CAP_MIB (Q-032). */
  evidence: z.boolean(),
  reasons: z.array(z.string()),
});

export const benchResultSchema = z.strictObject({
  schemaVersion: z.literal(1),
  /** ISO 8601 UTC time the run started. */
  startedAt: z.string(),
  machine: machineSchema,
  config: benchConfigSchema.required({ seed: true }).omit({ workDir: true }),
  runs: z.array(runSchema),
  /** REQ-GRM-005 runs: tokenize of a `bulk` file of `memoryRunBytes` per codec. */
  memoryRuns: z.array(runSchema),
  g1: g1Schema,
});
export type BenchResult = z.infer<typeof benchResultSchema>;
