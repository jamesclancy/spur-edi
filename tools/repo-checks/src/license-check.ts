import { z } from 'zod';
import { isLicenseAllowed } from './spdx.ts';

export { ALLOWED_LICENSES } from './spdx.ts';

/** Output of `pnpm licenses list --json`: license name to the packages that carry it. */
const pnpmLicensesSchema = z.record(
  z.string(),
  z.array(
    z.looseObject({
      name: z.string().min(1),
      versions: z.array(z.string()).min(1),
      license: z.string().optional(),
    }),
  ),
);

const licenseExceptionsSchema = z.strictObject({
  exceptions: z.array(
    z.strictObject({
      package: z.string().min(1),
      version: z.string().min(1).optional(),
      license: z.string().min(1),
      reason: z.string().trim().min(10, 'each exception needs a reason'),
    }),
  ),
});

export interface DependencyLicense {
  name: string;
  version: string;
  license: string;
}

export type LicenseException = z.infer<typeof licenseExceptionsSchema>['exceptions'][number];

export interface LicenseViolation {
  name: string;
  version: string;
  license: string;
  kind: 'not-allowed' | 'unknown';
}

const UNKNOWN = new Set(['', 'unknown', 'unlicensed', 'none']);

export function parsePnpmLicenses(json: unknown): DependencyLicense[] {
  const parsed = pnpmLicensesSchema.parse(json);
  const deps: DependencyLicense[] = [];
  for (const [key, packages] of Object.entries(parsed)) {
    for (const pkg of packages) {
      for (const version of pkg.versions) {
        deps.push({ name: pkg.name, version, license: pkg.license ?? key });
      }
    }
  }
  return deps.sort((a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version));
}

export function parseLicenseExceptions(json: unknown): LicenseException[] {
  return licenseExceptionsSchema.parse(json).exceptions;
}

function isExcepted(dep: DependencyLicense, exceptions: readonly LicenseException[]): boolean {
  return exceptions.some(
    (e) =>
      e.package === dep.name &&
      e.license === dep.license &&
      (e.version === undefined || e.version === dep.version),
  );
}

/** Every dependency whose license is outside the section 17 allowlist and not excepted. */
export function checkLicenses(
  deps: readonly DependencyLicense[],
  exceptions: readonly LicenseException[],
): LicenseViolation[] {
  const violations: LicenseViolation[] = [];
  for (const dep of deps) {
    if (isLicenseAllowed(dep.license) || isExcepted(dep, exceptions)) continue;
    const kind = UNKNOWN.has(dep.license.trim().toLowerCase()) ? 'unknown' : 'not-allowed';
    violations.push({ ...dep, kind });
  }
  return violations;
}

export function formatLicenseViolations(violations: readonly LicenseViolation[]): string {
  const lines = violations.map(
    (v) =>
      `  ${v.name}@${v.version}: ${v.kind === 'unknown' ? 'unknown license' : 'license'} "${v.license}"`,
  );
  return [
    `License gate failed: ${violations.length} package(s) outside the allowlist (section 17 gate 5).`,
    ...lines,
    'Replace the dependency, or add a reviewed entry with a reason to tools/repo-checks/license-exceptions.json.',
  ].join('\n');
}
