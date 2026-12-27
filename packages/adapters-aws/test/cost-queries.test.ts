import type { AthenaClient } from '@aws-sdk/client-athena';
import type { CloudWatchClient } from '@aws-sdk/client-cloudwatch';
import { SpurError } from '@spur/domain';
import { describe, expect, it } from 'vitest';
import { runAthenaQuery, sumMetric } from '../src/cost-queries.ts';

// Request shapes and paging with hand-written client fakes (Q-697); the real run is the G6
// checklist's `spur-cost daily` step (Q-690).

type Command = { constructor: { name: string }; input: Record<string, unknown> };

function fake(respond: (name: string, input: Record<string, unknown>, call: number) => unknown) {
  const calls: { name: string; input: Record<string, unknown> }[] = [];
  const client = {
    send: async (command: Command) => {
      const name = command.constructor.name;
      calls.push({ name, input: command.input });
      const out = respond(name, command.input, calls.length);
      if (out instanceof Error) throw out;
      return out;
    },
  };
  return { client, calls };
}

const cell = (v?: string) => (v === undefined ? {} : { VarCharValue: v });
const row = (...values: (string | undefined)[]) => ({ Data: values.map(cell) });

describe('NFR-10 runAthenaQuery', () => {
  const query = {
    workGroup: 'spur-staging-analytics',
    database: 'spur_staging_analytics',
    query: 'SELECT 1',
  };

  it('NFR-10 WP-608c starts the query in the workgroup, polls until it succeeds and maps every page to rows', async () => {
    let polls = 0;
    const { client, calls } = fake((name, input) => {
      if (name === 'StartQueryExecutionCommand') return { QueryExecutionId: 'q-1' };
      if (name === 'GetQueryExecutionCommand') {
        polls += 1;
        return { QueryExecution: { Status: { State: polls < 3 ? 'RUNNING' : 'SUCCEEDED' } } };
      }
      if (input.NextToken === undefined) {
        return {
          ResultSet: { Rows: [row('component', 'cost'), row('api', '1.5')] },
          NextToken: 't2',
        };
      }
      return { ResultSet: { Rows: [row('workers', undefined)] } };
    });
    const sleeps: number[] = [];
    const rows = await runAthenaQuery(client as unknown as AthenaClient, {
      ...query,
      pollMs: 500,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    });
    expect(rows).toEqual([
      { component: 'api', cost: '1.5' },
      { component: 'workers', cost: '' },
    ]);
    expect(calls[0]).toEqual({
      name: 'StartQueryExecutionCommand',
      input: {
        QueryString: 'SELECT 1',
        WorkGroup: 'spur-staging-analytics',
        QueryExecutionContext: { Database: 'spur_staging_analytics' },
      },
    });
    expect(calls.filter((c) => c.name === 'GetQueryResultsCommand').map((c) => c.input)).toEqual([
      { QueryExecutionId: 'q-1' },
      { QueryExecutionId: 'q-1', NextToken: 't2' },
    ]);
    expect(sleeps).toEqual([500, 500]);
  });

  it('NFR-10 WP-608c a failed or cancelled query is a SpurError naming the state, never retried', async () => {
    for (const state of ['FAILED', 'CANCELLED']) {
      const { client, calls } = fake((name) =>
        name === 'StartQueryExecutionCommand'
          ? { QueryExecutionId: 'q-2' }
          : { QueryExecution: { Status: { State: state, StateChangeReason: 'TABLE_NOT_FOUND' } } },
      );
      const error = await runAthenaQuery(client as unknown as AthenaClient, {
        ...query,
        sleep: async () => {},
      }).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(SpurError);
      expect((error as SpurError).message).toContain(`${state}: TABLE_NOT_FOUND`);
      expect(calls.filter((c) => c.name === 'StartQueryExecutionCommand')).toHaveLength(1);
    }
  });

  it('NFR-10 WP-608c a query still running after the last poll is a SpurError', async () => {
    const { client } = fake((name) =>
      name === 'StartQueryExecutionCommand'
        ? { QueryExecutionId: 'q-3' }
        : { QueryExecution: { Status: { State: 'RUNNING' } } },
    );
    await expect(
      runAthenaQuery(client as unknown as AthenaClient, {
        ...query,
        maxPolls: 2,
        sleep: async () => {},
      }),
    ).rejects.toThrow(/did not finish after 2 polls/);
  });
});

describe('NFR-10 sumMetric', () => {
  it('NFR-10 WP-608c sums one metric over every dimension set of the namespace for the window, across pages', async () => {
    const { client, calls } = fake((_name, input) =>
      input.NextToken === undefined
        ? { MetricDataResults: [{ Id: 'total', Values: [1200, 300] }], NextToken: 'n2' }
        : { MetricDataResults: [{ Id: 'total', Values: [500] }] },
    );
    const start = new Date('2027-01-10T00:00:00Z');
    const end = new Date('2027-01-11T00:00:00Z');
    const sum = await sumMetric(client as unknown as CloudWatchClient, {
      namespace: 'Spur',
      metricName: 'DocumentsParsed',
      start,
      end,
    });
    expect(sum).toBe(2000);
    expect(calls[0]?.input).toEqual({
      StartTime: start,
      EndTime: end,
      MetricDataQueries: [
        {
          Id: 'total',
          Expression: `SUM(SEARCH('Namespace="Spur" MetricName="DocumentsParsed"', 'Sum', 86400))`,
          Period: 86400,
          ReturnData: true,
        },
      ],
    });
    expect(calls[1]?.input.NextToken).toBe('n2');
  });

  it('NFR-10 WP-608c refuses a metric or namespace name that would change the search expression', async () => {
    const { client, calls } = fake(() => ({ MetricDataResults: [] }));
    const window = { start: new Date(0), end: new Date(86_400_000) };
    for (const bad of [
      { namespace: 'Spur" OR "x', metricName: 'DocumentsParsed' },
      { namespace: 'Spur', metricName: "a')" },
    ]) {
      await expect(
        sumMetric(client as unknown as CloudWatchClient, { ...bad, ...window }),
      ).rejects.toThrow(SpurError);
    }
    expect(calls).toEqual([]);
  });
});
