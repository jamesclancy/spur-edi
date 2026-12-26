import { FirehoseWriter } from '@spur/adapters-aws';
import { silentLogger } from '@spur/adapters-local';
import { DEFAULT_RETENTION, encodeEvent } from '@spur/tracking';
import { describe, expect, it } from 'vitest';
import { createAnalyticsHandler } from '../src/analytics-lambda.ts';
import { artifactItem, linkItem, streamRecord, TENANT_A } from './support.ts';

// AC2 through the real writer over a hand-written client fake (Q-697): no SDK import here.

type Client = ConstructorParameters<typeof FirehoseWriter>[0]['client'];
interface Call {
  rows: { seq?: number; artifact_id: string }[];
  bytes: number;
}

/** A client that fails the rows `fail(row, call)` picks; every call is recorded. */
function setup(fail: (row: Record<string, unknown>, call: number) => boolean = () => false) {
  const calls: Call[] = [];
  const client = {
    send: async (command: { input: { Records: { Data: Uint8Array }[] } }) => {
      const records = command.input.Records;
      const rows = records.map((r) => JSON.parse(new TextDecoder().decode(r.Data)));
      calls.push({ rows, bytes: records.reduce((n, r) => n + r.Data.length, 0) });
      const responses = rows.map((row, i) =>
        fail(row, calls.length) ? { ErrorCode: 'InternalFailure' } : { RecordId: `r${i}` },
      );
      return {
        FailedPutCount: responses.filter((r) => 'ErrorCode' in r).length,
        RequestResponses: responses,
      };
    },
  } as unknown as Client;
  const writer = new FirehoseWriter({ client, streamName: 's', sleep: async () => {} });
  return { calls, handler: createAnalyticsHandler({ writer, logger: silentLogger }) };
}

// `SENT` keeps its message in the row (Q-850 point 5), so a long one makes a large row.
const event = (artifactId: string, seq: number, message = 'The file was sent') =>
  encodeEvent(
    TENANT_A,
    { artifactId, at: '2026-12-02T10:00:00.000Z', seq, level: 'info', code: 'SENT', message },
    DEFAULT_RETENTION,
  );

describe('WP-609 AC2 analytics forwarder', () => {
  it('Q-696 sends rows in calls within the count and size limits, one row per artifact or event', async () => {
    const { calls, handler } = setup();
    const artifact = artifactItem(TENANT_A);
    const Records = [
      streamRecord('0', artifact),
      streamRecord('1', linkItem(TENANT_A, artifact.id as string, artifact.id as string)),
      ...Array.from({ length: 1_100 }, (_, n) =>
        streamRecord(String(n + 2), event(artifact.id as string, n, 'x'.repeat(10_000)), 'INSERT'),
      ),
    ];
    expect(await handler({ Records })).toEqual({ batchItemFailures: [] });
    expect(calls.flatMap((c) => c.rows)).toHaveLength(1_101);
    for (const call of calls) {
      expect(call.rows.length).toBeLessThanOrEqual(500);
      expect(call.bytes).toBeLessThanOrEqual(4 * 1024 * 1024);
    }
    // 10 KB rows: the byte limit, not the count, splits the batch.
    expect((calls[0] as Call).rows.length).toBeLessThan(500);
  });

  it('Q-696 retries failed records and reports only those still failing as batch item failures', async () => {
    const id = artifactItem(TENANT_A).id as string;
    // seq 1 fails once and then lands; seq 3 fails every time.
    const { calls, handler } = setup((row, call) => row.seq === 3 || (row.seq === 1 && call === 1));
    const Records = [0, 1, 2, 3].map((seq) => streamRecord(`s${seq}`, event(id, seq), 'INSERT'));
    expect(await handler({ Records })).toEqual({ batchItemFailures: [{ itemIdentifier: 's3' }] });
    expect(calls.map((c) => c.rows.map((r) => r.seq))).toEqual([[0, 1, 2, 3], [1, 3], [3]]);
  });

  it('Q-696 an unreadable record is reported; a refused call reports every row; skipped kinds send nothing', async () => {
    const { calls, handler } = setup();
    const corrupt = streamRecord('bad', { ...artifactItem(TENANT_A), version: 'x' });
    const link = streamRecord('link', linkItem(TENANT_A, 'a', 'b'));
    expect(await handler({ Records: [corrupt, link] })).toEqual({
      batchItemFailures: [{ itemIdentifier: 'bad' }],
    });
    expect(calls).toEqual([]);

    const refusing = createAnalyticsHandler({
      writer: {
        putRecords: async () => {
          throw new Error('refused');
        },
      },
      logger: silentLogger,
    });
    const Records = [streamRecord('a', artifactItem(TENANT_A)), link];
    expect(await refusing({ Records })).toEqual({ batchItemFailures: [{ itemIdentifier: 'a' }] });
    await expect(refusing({})).rejects.toMatchObject({ code: 'FIELD_INVALID' });
  });
});
