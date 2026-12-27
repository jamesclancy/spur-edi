import { parseArgs } from 'node:util';
import { z } from 'zod';
import {
  DOCUMENTS_METRIC,
  dailyCostQuery,
  databaseOf,
  dayWindow,
  documentsParsedExpression,
  ENVIRONMENTS,
  workGroupOf,
} from './query.ts';
import { costRowSchema, renderDailyReport } from './report.ts';

export const USAGE = `Usage: spur-cost daily --env <test|staging|prod> --date <YYYY-MM-DD> [--region <region>] [--dry-run]

Prints one UTC day's infrastructure cost per million documents (NFR-10): the cost by spur:component
from the CUR 2.0 export (Athena, the analytics workgroup) divided by that day's DocumentsParsed sum.
Run by a person with read access to the environment's account (Q-690); no CI job runs it.
  --dry-run  print the Athena query and the metric query; make no AWS call
  --region   where the analytics stack runs (default us-east-1)
Exit codes: 0 ok, 1 an AWS call failed or returned something unexpected, 2 usage error.
`;

/** The reads `daily` needs; the binary builds them on the adapters-aws helpers. */
export interface CostSources {
  query(sql: string, where: { workGroup: string; database: string }): Promise<unknown[]>;
  documentsParsed(start: Date, end: Date): Promise<number>;
}

export interface CliDeps {
  out(text: string): void;
  err(text: string): void;
  /** Opens the AWS clients; never called for a dry run or a usage error. */
  sources(region: string): CostSources;
}

const date = z.iso.date();
const argsSchema = z.strictObject({
  env: z.enum(ENVIRONMENTS),
  date,
  region: z
    .string()
    .regex(/^[a-z]{2}(-[a-z]+)+-\d$/)
    .default('us-east-1'),
  'dry-run': z.boolean().default(false),
});

/** `spur-cost <command> ...`; resolves to the exit code. */
export async function main(argv: readonly string[], deps: CliDeps): Promise<number> {
  let args: z.infer<typeof argsSchema>;
  try {
    const parsed = parseArgs({
      args: [...argv],
      allowPositionals: true,
      strict: true,
      options: {
        env: { type: 'string' },
        date: { type: 'string' },
        region: { type: 'string' },
        'dry-run': { type: 'boolean' },
      },
    });
    if (parsed.positionals.length !== 1 || parsed.positionals[0] !== 'daily') {
      throw new Error('the only command is daily');
    }
    args = argsSchema.parse(parsed.values);
  } catch (error) {
    deps.err(`spur-cost: ${error instanceof Error ? error.message : String(error)}\n${USAGE}`);
    return 2;
  }

  const sql = dailyCostQuery({ env: args.env, date: args.date });
  const where = { workGroup: workGroupOf(args.env), database: databaseOf(args.env) };
  const { start, end } = dayWindow(args.date);
  if (args['dry-run']) {
    deps.out(
      [
        `Workgroup: ${where.workGroup}`,
        `Database: ${where.database}`,
        'Athena query:',
        sql,
        '',
        `CloudWatch GetMetricData (${args.region}), ${DOCUMENTS_METRIC.namespace}/${DOCUMENTS_METRIC.metricName}:`,
        documentsParsedExpression,
        `Window: ${start.toISOString()}/${end.toISOString()}`,
        '',
      ].join('\n'),
    );
    return 0;
  }

  try {
    const sources = deps.sources(args.region);
    const raw = await sources.query(sql, where);
    const rows = raw.map((row) => {
      const parsed = costRowSchema.safeParse(row);
      if (!parsed.success) {
        // Field names only: a row carries no payload, but nothing of it is echoed.
        const fields = parsed.error.issues.map((i) => i.path.join('.')).join(', ');
        throw new Error(`unexpected Athena row (fields: ${fields})`);
      }
      return parsed.data;
    });
    const documents = await sources.documentsParsed(start, end);
    deps.out(renderDailyReport({ env: args.env, date: args.date, rows, documents }));
    return 0;
  } catch (error) {
    deps.err(`spur-cost: ${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
}
