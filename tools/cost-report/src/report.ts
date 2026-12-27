import { Decimal } from 'decimal.js';
import { z } from 'zod';
import type { EnvironmentName } from './query.ts';

/** A row of the daily cost query, as Athena returns it (strings). */
export const costRowSchema = z.strictObject({
  component: z.string().min(1),
  cost: z.string().regex(/^-?\d+(\.\d+)?$/, 'must be a decimal number'),
});
export type CostRow = z.infer<typeof costRowSchema>;

export interface DailyReportInput {
  env: EnvironmentName;
  date: string;
  rows: readonly CostRow[];
  /** That day's `DocumentsParsed` sum. */
  documents: number;
}

const usd = (d: Decimal) => d.toFixed(2, Decimal.ROUND_HALF_UP);

/**
 * The daily report (NFR-10): documents, total cost, cost per million documents, and the cost of
 * each `spur:component`, largest first. Decimal arithmetic throughout; amounts in USD to cents.
 */
export function renderDailyReport({ env, date, rows, documents }: DailyReportInput): string {
  const costs = rows
    .map((r) => ({ component: r.component, cost: new Decimal(r.cost) }))
    .sort((a, b) => b.cost.comparedTo(a.cost) || a.component.localeCompare(b.component));
  const total = costs.reduce((sum, r) => sum.plus(r.cost), new Decimal(0));
  const perMillion =
    documents > 0
      ? `${usd(total.times(1_000_000).dividedBy(documents))} USD`
      : 'n/a (no documents parsed)';
  const nameWidth = Math.max(0, ...costs.map((r) => r.component.length));
  const costWidth = Math.max(0, ...costs.map((r) => usd(r.cost).length));
  return [
    `spur-cost daily: ${env}, ${date} (UTC)`,
    `Documents parsed: ${documents.toLocaleString('en-US')}`,
    `Total cost: ${usd(total)} USD`,
    `Cost per million documents: ${perMillion}`,
    '',
    'By spur:component:',
    ...costs.map(
      (r) => `  ${r.component.padEnd(nameWidth)}  ${usd(r.cost).padStart(costWidth + 2)} USD`,
    ),
    '',
  ].join('\n');
}
