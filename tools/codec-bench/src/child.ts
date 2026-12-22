// One measured run, as the child process the runner starts executes it (WP-113): warm up on a
// small input, take the memory baseline, read the input, run the operation `iterations` times and
// report the times, the work done and the peak memory. With `inputInBaseline` the input is read
// before the baseline, so the peak is the operation's own growth (REQ-ENG-008 AC2). The runner starts it under the memory cap
// (Q-032); the meter also fails the run once the resident set passes the cap.
import { readFileSync } from 'node:fs';
import { z } from 'zod';
import { benchGrammar } from './grammars.ts';
import { collect, MemoryMeter } from './memory.ts';
import { type OperationOutcome, prepare, runOperation } from './operations.ts';
import { type ChildResult, codecSchema, operationSchema } from './schema.ts';

export const childSpecSchema = z.strictObject({
  codec: codecSchema,
  operation: operationSchema,
  inputPath: z.string().min(1),
  warmupPath: z.string().min(1),
  iterations: z.number().int().min(1),
  /** The resident set size the run may not pass, in bytes. */
  capBytes: z.number().int().min(1),
  /**
   * Read the input before the baseline, so the peak leaves the input bytes out. A baseline taken
   * before the read is noisy below the input size: the input buffer reuses memory that was resident
   * at the baseline, by up to a few MiB, so an operation's own growth can hide in it.
   */
  inputInBaseline: z.boolean().optional(),
});
export type ChildSpec = z.infer<typeof childSpecSchema>;

const read = (path: string): Uint8Array => {
  const buffer = readFileSync(path);
  return new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.length);
};

/** Runs `spec` in this process and returns what the child prints. */
export function runChild(spec: ChildSpec): ChildResult {
  const { codec, operation } = spec;
  const grammar = benchGrammar(codec);
  const warmup = read(spec.warmupPath);
  runOperation({ codec, operation, grammar, input: warmup });
  let input: Uint8Array;
  let meter: MemoryMeter;
  let prepared: ReturnType<typeof prepare> | undefined;
  if (operation === 'serialize') {
    // The trees are the serializer's input: they are part of the baseline, not of its peak.
    input = read(spec.inputPath);
    prepared = prepare(codec, input, grammar);
    meter = new MemoryMeter(spec.capBytes);
  } else if (spec.inputInBaseline === true) {
    input = read(spec.inputPath);
    meter = new MemoryMeter(spec.capBytes);
  } else {
    meter = new MemoryMeter(spec.capBytes);
    input = read(spec.inputPath);
  }
  const times: number[] = [];
  let outcome: OperationOutcome | undefined;
  for (let i = 0; i < spec.iterations; i++) {
    if (i > 0) collect();
    const start = performance.now();
    outcome = runOperation({
      codec,
      operation,
      grammar,
      input,
      ...(prepared === undefined ? {} : { prepared }),
      sample: () => meter.sample(),
    });
    times.push(performance.now() - start);
    meter.sample();
  }
  const done = outcome as OperationOutcome;
  return { codec, operation, ...done, times, memory: meter.result() };
}
