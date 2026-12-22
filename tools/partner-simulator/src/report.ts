import { z } from 'zod';
import { PERSONA_NAMES, type PersonaName } from './config.ts';

/**
 * Every symptom a run can report (AC9). Reports name failures by persona, scenario and one of
 * these fixed texts only, never by payload content, file names or control numbers, in line with
 * the holdout reporting rule (section 17).
 */
export const SYMPTOMS = [
  'missing CONTRL',
  'missing INVOIC',
  'CONTRL rejects the interchange',
  'missing 855',
  'missing 856',
  'missing 810',
  'missing 997',
  '997 references a wrong group control number',
  '997 rejects the group',
  'control number mismatch in envelope',
  'malformed interchange',
  'wrong recipient',
  'unexpected document',
  'http-in did not accept the order',
  'http-in reply has no artifact id',
  'http-in unreachable',
  'missing confirmation',
  'unmatched confirmation',
  'confirmation is not JSON',
  'sftp upload failed',
  'as2 stub drop failed',
  'fault not produced',
  'nothing to acknowledge',
  'persona failed to run',
] as const;
export type Symptom = (typeof SYMPTOMS)[number];

export interface ScenarioResult {
  scenario: string;
  sent: number;
  expected: number;
  received: number;
  /** Symptoms, one entry per occurrence. */
  mismatches: Symptom[];
  durationMs: number;
}

export interface PersonaReport {
  persona: PersonaName;
  scenarios: ScenarioResult[];
}

export interface RunReport {
  seed: string;
  startedAt: string;
  durationMs: number;
  ok: boolean;
  personas: PersonaReport[];
}

export const mismatchCount = (report: RunReport): number =>
  report.personas.reduce((n, p) => n + p.scenarios.reduce((m, s) => m + s.mismatches.length, 0), 0);

/** Counts each symptom: `missing CONTRL` twice becomes `missing CONTRL (x2)`. */
function grouped(symptoms: readonly Symptom[]): string[] {
  const counts = new Map<Symptom, number>();
  for (const s of symptoms) counts.set(s, (counts.get(s) ?? 0) + 1);
  return [...counts].map(([s, n]) => (n === 1 ? s : `${s} (x${n})`));
}

/** The plain-text report: one line per scenario, one line per failure. */
export function formatReport(report: RunReport): string {
  const lines = [`partner-simulator run, seed ${report.seed}, ${report.startedAt}`];
  for (const persona of report.personas) {
    for (const s of persona.scenarios) {
      const status = s.mismatches.length === 0 ? 'ok  ' : 'FAIL';
      lines.push(
        `${status} ${persona.persona} ${s.scenario}: sent ${s.sent}, expected ${s.expected}, received ${s.received}, ${(s.durationMs / 1000).toFixed(1)}s`,
      );
      for (const symptom of grouped(s.mismatches)) {
        lines.push(`     ${persona.persona} / ${s.scenario} / ${symptom}`);
      }
    }
  }
  const failures = mismatchCount(report);
  lines.push(
    failures === 0
      ? `all personas passed in ${(report.durationMs / 1000).toFixed(1)}s`
      : `${failures} mismatch${failures === 1 ? '' : 'es'} in ${(report.durationMs / 1000).toFixed(1)}s`,
  );
  return `${lines.join('\n')}\n`;
}

/** A run report read back from the service, validated at the boundary. */
export const runReportSchema = z.object({
  seed: z.string(),
  startedAt: z.string(),
  durationMs: z.number(),
  ok: z.boolean(),
  personas: z.array(
    z.object({
      persona: z.enum(PERSONA_NAMES),
      scenarios: z.array(
        z.object({
          scenario: z.string(),
          sent: z.number(),
          expected: z.number(),
          received: z.number(),
          mismatches: z.array(z.enum(SYMPTOMS)),
          durationMs: z.number(),
        }),
      ),
    }),
  ),
});
