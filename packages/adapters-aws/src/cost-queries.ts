import {
  AthenaClient,
  GetQueryExecutionCommand,
  GetQueryResultsCommand,
  type GetQueryResultsCommandOutput,
  StartQueryExecutionCommand,
} from '@aws-sdk/client-athena';
import {
  CloudWatchClient,
  GetMetricDataCommand,
  type GetMetricDataCommandOutput,
} from '@aws-sdk/client-cloudwatch';
import { SpurError } from '@spur/domain';
import { z } from 'zod';

// Q-868 (WP-608c, NFR-10): the two reads of `spur-cost daily`, an Athena query over the CUR 2.0
// table and one day's sum of a metric. Run only by a person with credentials (Q-690).

export interface AthenaQueryOptions {
  workGroup: string;
  database: string;
  query: string;
  /** Between polls of the query's state; default 1 s. */
  pollMs?: number;
  /** Polls before giving up; default 300 (five minutes at 1 s). */
  maxPolls?: number;
  sleep: (ms: number) => Promise<void>;
}

const optionsSchema = z.object({
  workGroup: z.string().min(1),
  database: z.string().min(1),
  query: z.string().min(1),
  pollMs: z.number().int().min(0).default(1000),
  maxPolls: z.number().int().min(1).default(300),
});

/**
 * Runs one query in a workgroup and returns its rows as objects keyed by the header row; a
 * missing cell is `''`. A failed, cancelled or unfinished query is a SpurError; nothing retries.
 */
export async function runAthenaQuery(
  client: Pick<AthenaClient, 'send'>,
  options: AthenaQueryOptions,
): Promise<Record<string, string>[]> {
  const { workGroup, database, query, pollMs, maxPolls } = optionsSchema.parse(options);
  const started = await client.send(
    new StartQueryExecutionCommand({
      QueryString: query,
      WorkGroup: workGroup,
      QueryExecutionContext: { Database: database },
    }),
  );
  const id = started.QueryExecutionId;
  if (id === undefined) throw new SpurError('INTERNAL', 'Athena returned no query execution id');
  for (let poll = 1; ; poll += 1) {
    const { QueryExecution } = await client.send(
      new GetQueryExecutionCommand({ QueryExecutionId: id }),
    );
    const state = QueryExecution?.Status?.State;
    if (state === 'SUCCEEDED') break;
    if (state === 'FAILED' || state === 'CANCELLED') {
      const reason = QueryExecution?.Status?.StateChangeReason ?? 'no reason given';
      throw new SpurError('INTERNAL', `Athena query ${id} ${state}: ${reason}`);
    }
    if (poll >= maxPolls) {
      throw new SpurError('INTERNAL', `Athena query ${id} did not finish after ${maxPolls} polls`);
    }
    await options.sleep(pollMs);
  }
  const rows: string[][] = [];
  let next: string | undefined;
  do {
    const page: GetQueryResultsCommandOutput = await client.send(
      new GetQueryResultsCommand({
        QueryExecutionId: id,
        ...(next === undefined ? {} : { NextToken: next }),
      }),
    );
    for (const row of page.ResultSet?.Rows ?? []) {
      rows.push((row.Data ?? []).map((d) => d.VarCharValue ?? ''));
    }
    next = page.NextToken;
  } while (next !== undefined);
  const [header = [], ...data] = rows;
  return data.map((values) => Object.fromEntries(header.map((h, i) => [h, values[i] ?? ''])));
}

/** A CloudWatch namespace or metric name, so it cannot change the search expression. */
const NAME = /^[A-Za-z0-9_./-]+$/;

export interface MetricSumOptions {
  namespace: string;
  metricName: string;
  start: Date;
  end: Date;
}

/** The search expression `sumMetric` sends: one metric, every dimension set, summed per day. */
export const metricSumExpression = (namespace: string, metricName: string): string =>
  `SUM(SEARCH('Namespace="${namespace}" MetricName="${metricName}"', 'Sum', 86400))`;

/**
 * The sum of a metric over every dimension set of its namespace in [start, end), from
 * `GetMetricData` with a search expression (two weeks of data, where Metrics Insights reads three
 * hours). Every page is read.
 */
export async function sumMetric(
  client: Pick<CloudWatchClient, 'send'>,
  options: MetricSumOptions,
): Promise<number> {
  if (!NAME.test(options.namespace) || !NAME.test(options.metricName)) {
    throw new SpurError(
      'CONFIG_INVALID',
      'A metric or namespace name has characters outside [A-Za-z0-9_./-]',
    );
  }
  let total = 0;
  let next: string | undefined;
  do {
    const page: GetMetricDataCommandOutput = await client.send(
      new GetMetricDataCommand({
        StartTime: options.start,
        EndTime: options.end,
        MetricDataQueries: [
          {
            Id: 'total',
            Expression: metricSumExpression(options.namespace, options.metricName),
            Period: 86400,
            ReturnData: true,
          },
        ],
        ...(next === undefined ? {} : { NextToken: next }),
      }),
    );
    for (const result of page.MetricDataResults ?? []) {
      for (const value of result.Values ?? []) total += value;
    }
    next = page.NextToken;
  } while (next !== undefined);
  return total;
}

/** The clients `spur-cost` uses, with the default credential chain of the person running it. */
export function createCostQueryClients(region: string): {
  athena: AthenaClient;
  cloudwatch: CloudWatchClient;
} {
  return { athena: new AthenaClient({ region }), cloudwatch: new CloudWatchClient({ region }) };
}
