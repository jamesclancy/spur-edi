import type { SetId } from './manifest.ts';
import type { ScenarioResult } from './runner.ts';

/** Section 17 phase gate thresholds per holdout set, in percent. */
export const GATES: Record<SetId, { gate: string; critical: number; overall?: number }> = {
  A: { gate: 'G3', critical: 100, overall: 95 },
  B: { gate: 'G4', critical: 100, overall: 95 },
  C: { gate: 'G5', critical: 100 },
  D: { gate: 'G6', critical: 100, overall: 98 },
  // CR-093 decision: thresholds as G3 to G5.
  E: { gate: 'G7', critical: 100, overall: 95 },
};

export interface SetReport {
  set: SetId;
  gate: string;
  total: number;
  passed: number;
  failed: number;
  critical: { total: number; passed: number };
  /** Percentages, rounded to one decimal; 100 when there is nothing to count. */
  passRate: number;
  criticalPassRate: number;
  threshold: { critical: number; overall?: number };
  meetsGate: boolean;
  /** `step` is the number of the failed step, when a step failed (CR-037 section 15). */
  failures: { scenario: string; description: string; symptoms: string[]; step?: number }[];
}

export interface Report {
  target: string;
  sets: SetReport[];
  /** Every chosen set meets its gate threshold. */
  passed: boolean;
  /**
   * Q-883: `<set>/<name>: clean-up incomplete: <what remained>` per scenario whose tenant was not
   * closed down in full (counts and kinds only); absent when there is none. It changes no result.
   */
  cleanup?: string[];
}

/** Where the report sends the operator for what the runner could not close down. */
const CLEANUP_NOTE =
  'Clean-up incomplete: finish it by hand (docs/runbooks/g6-verification.md, G6-09)';

/**
 * The report scrubber (WP-608f deliverable 6): every value added, such as a resolved secret or
 * an API key, is replaced with `(secret)` in text about to be printed or written. A second guard;
 * no code path is meant to put a value there.
 */
export function createScrubber(): { add(value: string): void; scrub(text: string): string } {
  const values = new Set<string>();
  return {
    add(value) {
      // Too short a value would blank out ordinary words of the report.
      if (value.length >= 4) values.add(value);
    },
    scrub(text) {
      let out = text;
      // Longest first, so a value inside another is not left half replaced.
      for (const v of [...values].sort((a, b) => b.length - a.length))
        out = out.replaceAll(v, '(secret)');
      return out;
    },
  };
}

const rate = (passed: number, total: number): number =>
  total === 0 ? 100 : Math.round((passed / total) * 1000) / 10;

/** The pass-rate report per set (specs/holdout-format.md "Report"). */
export function buildReport(results: readonly ScenarioResult[], target: string): Report {
  const sets = [...new Set(results.map((r) => r.set))].sort();
  const reports = sets.map((set): SetReport => {
    const of = results.filter((r) => r.set === set);
    const passed = of.filter((r) => r.passed).length;
    const critical = of.filter((r) => r.critical);
    const criticalPassed = critical.filter((r) => r.passed).length;
    const { gate, ...threshold } = GATES[set];
    // Exact counts decide the gate, not the rounded percentages.
    const meetsCritical = criticalPassed * 100 >= threshold.critical * critical.length;
    const meetsOverall =
      threshold.overall === undefined || passed * 100 >= threshold.overall * of.length;
    return {
      set,
      gate,
      total: of.length,
      passed,
      failed: of.length - passed,
      critical: { total: critical.length, passed: criticalPassed },
      passRate: rate(passed, of.length),
      criticalPassRate: rate(criticalPassed, critical.length),
      threshold,
      meetsGate: meetsCritical && meetsOverall,
      failures: of
        .filter((r) => !r.passed)
        .map((r) => ({
          scenario: r.name,
          description: r.description,
          symptoms: r.symptoms,
          ...(r.step === undefined ? {} : { step: r.step }),
        })),
    };
  });
  const cleanup = results.flatMap((r) =>
    (r.cleanup ?? []).length === 0
      ? []
      : [`${r.set}/${r.name}: clean-up incomplete: ${(r.cleanup ?? []).join(', ')}`],
  );
  return {
    target,
    sets: reports,
    passed: reports.every((s) => s.meetsGate),
    ...(cleanup.length === 0 ? {} : { cleanup }),
  };
}

/**
 * The text report: totals, rates and gate per set, then each failure: the scenario with its
 * description, and each symptom as `scenario: symptom`.
 */
export function formatReport(report: Report): string {
  const lines = [`Holdout report (target ${report.target})`];
  for (const s of report.sets) {
    const overall = s.threshold.overall === undefined ? '' : `, ${s.threshold.overall}% overall`;
    lines.push(
      '',
      `Set ${s.set}: ${s.total} scenarios, ${s.passed} passed, ${s.failed} failed`,
      `  pass rate ${s.passRate}% overall, ${s.criticalPassRate}% critical (${s.critical.passed}/${s.critical.total})`,
      `  gate ${s.gate} (${s.threshold.critical}% critical${overall}): ${s.meetsGate ? 'met' : 'not met'}`,
    );
    for (const f of s.failures) {
      lines.push(`  failed ${f.scenario} (${f.description})`);
      for (const symptom of f.symptoms) lines.push(`  ${f.scenario}: ${symptom}`);
    }
  }
  if (report.cleanup !== undefined) {
    lines.push('', CLEANUP_NOTE, ...report.cleanup.map((line) => `  ${line}`));
  }
  lines.push(
    '',
    report.passed ? 'Result: every set meets its gate' : 'Result: a set misses its gate',
  );
  return `${lines.join('\n')}\n`;
}
