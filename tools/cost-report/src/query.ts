import { metricSumExpression } from '@spur/adapters-aws/cost';

// The Athena query and the metric of `spur-cost daily` (WP-608c, NFR-10). The names match the
// CDK resources (`infra/cdk/src/stacks/cost-report.ts`, `analytics-stack.ts`); infra's tests pin
// the same literals.

export const ENVIRONMENTS = ['test', 'staging', 'prod'] as const;
export type EnvironmentName = (typeof ENVIRONMENTS)[number];

/** The Athena workgroup and Glue database of an environment's analytics stack (WP-609). */
export const workGroupOf = (env: EnvironmentName): string => `spur-${env}-analytics`;
export const databaseOf = (env: EnvironmentName): string => `spur_${env}_analytics`;
/** The Glue table over the CUR 2.0 export (WP-608c). */
export const COST_TABLE = 'cost_and_usage';

/**
 * Cost allocation tags as CUR 2.0 names them in `resource_tags`: `user_` and the tag key with
 * `:` replaced (Q-869; confirmed at G6 against the first export).
 */
export const COMPONENT_TAG = 'user_spur_component';
export const ENV_TAG = 'user_spur_env';
/** Costs of resources without a `spur:component` tag (data transfer, the account's own fees). */
export const UNTAGGED = '(untagged)';

/** The metric the unit cost divides by (section 16), summed over every dimension set. */
export const DOCUMENTS_METRIC = { namespace: 'Spur', metricName: 'DocumentsParsed' } as const;
/** The expression `sumMetric` sends for it (printed by `--dry-run`). */
export const documentsParsedExpression = metricSumExpression(
  DOCUMENTS_METRIC.namespace,
  DOCUMENTS_METRIC.metricName,
);

/** One UTC day as [start, end). The date is already checked as `YYYY-MM-DD`. */
export function dayWindow(date: string): { start: Date; end: Date } {
  const start = new Date(`${date}T00:00:00Z`);
  return { start, end: new Date(start.getTime() + 86_400_000) };
}

const timestamp = (d: Date) => d.toISOString().slice(0, 19).replace('T', ' ');

/**
 * That day's usage cost by `spur:component`, as exact decimal text. Line items tagged with
 * another environment are left out; untagged ones count as `(untagged)`, so the total is the
 * account's. Taxes, credits and refunds are not infrastructure usage and are left out.
 */
export function dailyCostQuery({ env, date }: { env: EnvironmentName; date: string }): string {
  const { start, end } = dayWindow(date);
  return [
    `SELECT COALESCE(element_at(resource_tags, '${COMPONENT_TAG}'), '${UNTAGGED}') AS component,`,
    '  CAST(SUM(CAST(line_item_unblended_cost AS DECIMAL(38, 10))) AS VARCHAR) AS cost',
    `FROM "${databaseOf(env)}"."${COST_TABLE}"`,
    `WHERE billing_period = '${date.slice(0, 7)}'`,
    `  AND line_item_usage_start_date >= TIMESTAMP '${timestamp(start)}'`,
    `  AND line_item_usage_start_date < TIMESTAMP '${timestamp(end)}'`,
    `  AND (element_at(resource_tags, '${ENV_TAG}') = '${env}'`,
    `    OR element_at(resource_tags, '${ENV_TAG}') IS NULL)`,
    "  AND line_item_line_item_type IN ('Usage', 'DiscountedUsage', 'SavingsPlanCoveredUsage')",
    'GROUP BY 1',
    'ORDER BY 1',
  ].join('\n');
}
