import { describe, expect, it } from 'vitest';
import {
  countedStatuses,
  expectedShapes,
  FILES,
  mixedFiles,
  runFiles,
  shapesOf,
  writeBudget,
} from './support.ts';

// WP-608b AC1 and AC3 on the compose stack: the demo route (localdir in, ORDERS to JSON, localdir
// out, merge none) in a worker process whose queue sends every job two or three times, against a
// clean run of the same files. Small and short by default (SPUR_CHAOS_FILES raises the count).

describe('chaos: duplicate job deliveries (WP-608b)', () => {
  it('AC1 AC3 NFR-09 REQ-ENG-003 CR-031 REQ-TRK-002 with every job delivered at least twice, the outbound files equal a clean run, no artifact is duplicated, run counts are exact and writes stay within budget', async () => {
    const files = mixedFiles(608, FILES);
    const docs = files.reduce((n, f) => n + f.docs, 0);
    const budget = files.reduce((n, f) => n + writeBudget(f), 0);
    // No job is delivered again by its visibility running out, so `repeats` counts every repeat.
    const clean = await runFiles(files, { visibilitySeconds: 30 });
    const twice = await runFiles(files, { duplicate: true, visibilitySeconds: 30 });

    expect(clean.report.repeats).toBe(0);
    // Every job went out at least twice, every third send's jobs three times.
    expect(twice.report.jobs).toBeGreaterThan(files.length);
    expect(twice.report.repeats).toBeGreaterThan(twice.report.jobs);
    for (const r of [clean, twice]) {
      // One inbound file per file dropped: a repeated job never receives again.
      expect(r.report.roots).toHaveLength(files.length);
      expect(r.deadLettered).toEqual([]);
      // Every job sent, repeats included, was answered and deleted, none failed past the attempt
      // limit (SPEC-Q-874).
      expect(r.unanswered).toEqual([]);
      expect(r.overRetried).toEqual([]);
      const byName = new Map(r.outcomes.map((o) => [o.root.filename, o]));
      for (const f of files) {
        const o = byName.get(f.name);
        expect(o === undefined ? [] : shapesOf(o), f.name).toEqual(expectedShapes(f.docs));
        if (o === undefined) continue;
        const ids = [o.root, ...o.below].map((a) => a.id);
        expect(new Set(ids).size).toBe(ids.length);
        expect(o.run.status).toBe('ok');
        expect(o.run.counts).toMatchObject(countedStatuses(o));
      }
      // AC3 (Q-860): the happy-path budget, and one unit for each repeated job message,
      // the failed conditional lease that drops it (REQ-ENG-003).
      expect(r.report.units).toBeLessThanOrEqual(budget + r.report.repeats);
    }
    // AC1: the same outbound files, each once.
    expect(twice.outputs).toEqual(clean.outputs);
    expect([...twice.outputs.values()]).toEqual(Array.from({ length: docs }, () => 1));
  }, 600_000);
});
