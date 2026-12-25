import { prod } from './prod.ts';
import {
  ENVIRONMENT_NAMES,
  type EnvironmentConfig,
  type EnvironmentConfigInput,
  type EnvironmentName,
  environmentConfigSchema,
} from './schema.ts';
import { staging } from './staging.ts';
import { test } from './test.ts';

export {
  ENVIRONMENT_NAMES,
  type EnvironmentConfig,
  type EnvironmentConfigInput,
  type EnvironmentName,
  STAGING_RETENTION_DAYS,
} from './schema.ts';

/** The committed environment files, before validation. */
export const ENVIRONMENTS: Readonly<Record<EnvironmentName, EnvironmentConfigInput>> = {
  test,
  staging,
  prod,
};

/** An environment config that fails validation; the message names each bad field. */
export class EnvironmentConfigError extends Error {
  override readonly name = 'EnvironmentConfigError';
}

/** Deploy-time values that replace the committed placeholders. */
export interface EnvironmentOverrides {
  account?: string;
  region?: string;
  availabilityZones?: string[];
  payloadBucketName?: string;
  consoleOrigins?: string[];
}

/** Validates an environment config (REQ-CON-003); throws naming every bad field. */
export function parseEnvironmentConfig(input: unknown): EnvironmentConfig {
  const result = environmentConfigSchema.safeParse(input);
  if (result.success) return result.data;
  const env =
    typeof input === 'object' && input !== null && 'envName' in input
      ? String((input as { envName: unknown }).envName)
      : 'unknown';
  const problems = result.error.issues.map(
    (issue) => `${issue.path.length > 0 ? issue.path.join('.') : '(root)'}: ${issue.message}`,
  );
  throw new EnvironmentConfigError(
    `invalid environment config "${env}":\n  ${problems.join('\n  ')}`,
  );
}

function isEnvironmentName(name: string): name is EnvironmentName {
  return (ENVIRONMENT_NAMES as readonly string[]).includes(name);
}

/** Loads and validates the named environment's config with deploy-time overrides applied. */
export function loadEnvironmentConfig(
  name: string,
  overrides: EnvironmentOverrides = {},
): EnvironmentConfig {
  if (!isEnvironmentName(name)) {
    throw new EnvironmentConfigError(
      `unknown environment "${name}": expected one of ${ENVIRONMENT_NAMES.join(', ')}`,
    );
  }
  const defined = Object.fromEntries(
    Object.entries(overrides).filter(([, value]) => value !== undefined),
  );
  return parseEnvironmentConfig({ ...ENVIRONMENTS[name], ...defined });
}
