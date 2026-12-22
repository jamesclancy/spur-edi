// Whether a run counts as Gate G1 evidence for decision D-01 (Q-032): only on arm64, and only when
// every measured child process ran under the 1,024 MB cap of the arm64 Lambda it stands in for.
import { type BenchResult, G1_MEMORY_CAP_MIB, type Machine, type RunResult } from './schema.ts';

export function g1Evidence(machine: Machine, runs: readonly RunResult[]): BenchResult['g1'] {
  const reasons: string[] = [];
  if (machine.arch !== 'arm64') reasons.push(`The architecture is ${machine.arch}, not arm64`);
  if (runs.length === 0) reasons.push('No run was measured');
  const uncapped = runs.filter((r) => r.cap.memoryCapMiB !== G1_MEMORY_CAP_MIB).length;
  if (uncapped > 0) {
    reasons.push(`${uncapped} of ${runs.length} runs were not capped at ${G1_MEMORY_CAP_MIB} MiB`);
  }
  return { evidence: reasons.length === 0, reasons };
}
