import { z } from 'zod';

/**
 * Section 17 gate 6: osv-scanner findings of high or critical severity fail
 * unless recorded in osv-exceptions.json with a reason. A finding whose
 * severity cannot be determined is treated as high.
 */

const vulnerabilitySchema = z.looseObject({
  id: z.string(),
  aliases: z.array(z.string()).optional(),
  database_specific: z.looseObject({ severity: z.string().optional() }).optional(),
});

const groupSchema = z.looseObject({
  ids: z.array(z.string()).min(1),
  aliases: z.array(z.string()).optional(),
  max_severity: z.string().optional(),
});

const osvReportSchema = z.looseObject({
  results: z
    .array(
      z.looseObject({
        packages: z
          .array(
            z.looseObject({
              package: z.looseObject({ name: z.string(), version: z.string().optional() }),
              vulnerabilities: z.array(vulnerabilitySchema).optional(),
              groups: z.array(groupSchema).optional(),
            }),
          )
          .optional(),
      }),
    )
    .nullish(),
});

const osvExceptionsSchema = z.strictObject({
  exceptions: z.array(
    z.strictObject({
      id: z.string().min(1),
      reason: z.string().trim().min(10, 'each exception needs a reason'),
    }),
  ),
});

export type OsvReport = z.infer<typeof osvReportSchema>;
export type OsvException = z.infer<typeof osvExceptionsSchema>['exceptions'][number];

export interface OsvFinding {
  package: string;
  ids: string[];
  severity: string;
}

const HIGH_SCORE = 7;
const HIGH_LABELS = new Set(['HIGH', 'CRITICAL']);
const LOWER_LABELS = new Set(['LOW', 'MODERATE', 'MEDIUM']);

export const parseOsvReport = (json: unknown): OsvReport => osvReportSchema.parse(json);

export const parseOsvExceptions = (json: unknown): OsvException[] =>
  osvExceptionsSchema.parse(json).exceptions;

type Vulnerability = z.infer<typeof vulnerabilitySchema>;
type Group = z.infer<typeof groupSchema>;

/** Returns the severity to report when the group is high or unknown, or undefined when it is lower. */
function blockingSeverity(
  group: Group,
  vulnerabilities: readonly Vulnerability[],
): string | undefined {
  const score = Number.parseFloat(group.max_severity ?? '');
  if (Number.isFinite(score)) return score >= HIGH_SCORE ? (group.max_severity ?? '') : undefined;
  const labels = vulnerabilities
    .filter((v) => group.ids.includes(v.id))
    .map((v) => v.database_specific?.severity?.toUpperCase())
    .filter((label): label is string => label !== undefined);
  const high = labels.find((label) => HIGH_LABELS.has(label));
  if (high !== undefined) return high;
  if (labels.length > 0 && labels.every((label) => LOWER_LABELS.has(label))) return undefined;
  return 'unknown';
}

export function checkOsvFindings(
  report: OsvReport,
  exceptions: readonly OsvException[],
): OsvFinding[] {
  const excepted = new Set(exceptions.map((e) => e.id));
  const findings: OsvFinding[] = [];
  for (const result of report.results ?? []) {
    for (const pkg of result.packages ?? []) {
      const vulnerabilities = pkg.vulnerabilities ?? [];
      const groups: Group[] =
        pkg.groups ?? vulnerabilities.map((v) => ({ ids: [v.id], aliases: v.aliases ?? [] }));
      for (const group of groups) {
        const names = [...group.ids, ...(group.aliases ?? [])];
        if (names.some((name) => excepted.has(name))) continue;
        const severity = blockingSeverity(group, vulnerabilities);
        if (severity === undefined) continue;
        const label = pkg.package.version
          ? `${pkg.package.name}@${pkg.package.version}`
          : pkg.package.name;
        findings.push({ package: label, ids: group.ids, severity });
      }
    }
  }
  return findings;
}
