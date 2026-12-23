// Whether a run counts as Gate G2 evidence for decision D-05 (Q-229, after Q-032): only on arm64,
// and only when the measured process ran under the 1,024 MB cap of the arm64 Lambda it stands in
// for and stayed under it.
import { type BenchConfig, type ChildResult, G2_MEMORY_CAP_MIB, type Machine } from './schema.ts';

/** How the measured process was capped: a child process with the V8 heap limit, or a Lambda. */
export type CapKind = 'child-process' | 'lambda' | 'none';

const MIB = 1024 * 1024;

export function g2Evidence(
  machine: Machine,
  config: BenchConfig,
  result: ChildResult,
  cappedBy: CapKind,
): { evidence: boolean; reasons: string[] } {
  const reasons: string[] = [];
  if (machine.arch !== 'arm64') reasons.push(`The architecture is ${machine.arch}, not arm64`);
  const lambdaCap = cappedBy === 'lambda' && machine.lambdaMemoryMb === G2_MEMORY_CAP_MIB;
  const childCap = cappedBy === 'child-process' && config.memoryCapMiB === G2_MEMORY_CAP_MIB;
  if (!lambdaCap && !childCap) {
    reasons.push(`The measured process was not capped at ${G2_MEMORY_CAP_MIB} MiB`);
  }
  if (result.peakRssBytes > G2_MEMORY_CAP_MIB * MIB) {
    reasons.push(`The measured process passed ${G2_MEMORY_CAP_MIB} MiB of resident memory`);
  }
  if (config.lines !== 1_000) reasons.push(`The order has ${config.lines} lines, not 1,000`);
  return { evidence: reasons.length === 0, reasons };
}
