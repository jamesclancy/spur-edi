import type { FirehoseClient, PutRecordBatchCommand } from '@aws-sdk/client-firehose';
import { SpurError } from '@spur/domain';
import { describe, expect, it } from 'vitest';
import {
  chunkRecords,
  FIREHOSE_MAX_BATCH_BYTES,
  FIREHOSE_MAX_BATCH_RECORDS,
  FIREHOSE_MAX_RECORD_BYTES,
  FirehoseWriter,
} from '../src/index.ts';

// Request shapes, chunking and retries with a hand-written client fake (Q-697); the moto contract
// tests are in test/int/firehose-writer.int.test.ts.

type Respond = (records: Uint8Array[], call: number) => unknown;

function writerWith(respond: Respond = (r) => ok(r.length)) {
  const calls: Uint8Array[][] = [];
  const sleeps: number[] = [];
  const client = {
    send: async (command: PutRecordBatchCommand) => {
      expect(command.input.DeliveryStreamName).toBe('spur-test-analytics');
      const records = (command.input.Records ?? []).map((r) => r.Data as Uint8Array);
      calls.push(records);
      const result = respond(records, calls.length);
      if (result instanceof Error) throw result;
      return result;
    },
  } as unknown as FirehoseClient;
  const writer = new FirehoseWriter({
    client,
    streamName: 'spur-test-analytics',
    sleep: async (ms) => {
      sleeps.push(ms);
    },
  });
  return { writer, calls, sleeps };
}

const ok = (n: number) => ({
  FailedPutCount: 0,
  RequestResponses: Array.from({ length: n }, (_, i) => ({ RecordId: `r${i}` })),
});
const record = (text: string) => new TextEncoder().encode(text);
const text = (data: Uint8Array) => new TextDecoder().decode(data);
const awsError = (name: string, status: number) =>
  Object.assign(new Error('echoes the request'), { name, $metadata: { httpStatusCode: status } });

describe('FirehoseWriter (WP-609)', () => {
  it('Q-697 AC3 chunks by Firehose per-call record count and bytes', () => {
    expect(FIREHOSE_MAX_BATCH_RECORDS).toBe(500);
    expect(FIREHOSE_MAX_BATCH_BYTES).toBe(4 * 1024 * 1024);
    expect(chunkRecords([1, 1, 1, 1, 1], 2, 100)).toEqual([[0, 1], [2, 3], [4]]);
    expect(chunkRecords([40, 40, 40, 10], 10, 100)).toEqual([
      [0, 1],
      [2, 3],
    ]);
    const sizes = Array.from({ length: 1_200 }, () => 10);
    expect(chunkRecords(sizes, 500, FIREHOSE_MAX_BATCH_BYTES).map((c) => c.length)).toEqual([
      500, 500, 200,
    ]);
  });

  it('Q-697 AC3 sends every record once, in order, in calls within the limits', async () => {
    const { writer, calls } = writerWith();
    const records = Array.from({ length: 1_001 }, (_, i) => record(`{"n":${i}}\n`));
    expect(await writer.putRecords(records)).toEqual({ failed: [] });
    expect(calls.map((c) => c.length)).toEqual([500, 500, 1]);
    expect(calls.flat().map(text)).toEqual(records.map(text));
  });

  it('Q-697 AC3 retries only the records Firehose failed, with backoff', async () => {
    const { writer, calls, sleeps } = writerWith((records, call) =>
      call === 1
        ? {
            FailedPutCount: 1,
            RequestResponses: records.map((_, i) =>
              i === 1 ? { ErrorCode: 'ServiceUnavailableException' } : { RecordId: `r${i}` },
            ),
          }
        : ok(records.length),
    );
    const records = ['a', 'b', 'c'].map(record);
    expect(await writer.putRecords(records)).toEqual({ failed: [] });
    expect(calls.map((c) => c.map(text))).toEqual([['a', 'b', 'c'], ['b']]);
    expect(sleeps).toEqual([100]);
  });

  it('Q-697 AC3 reports the records still failing after the last attempt, by input index', async () => {
    const { writer, calls, sleeps } = writerWith((records) => ({
      FailedPutCount: 1,
      RequestResponses: records.map((r, i) =>
        text(r) === 'b' ? { ErrorCode: 'InternalFailure' } : { RecordId: `r${i}` },
      ),
    }));
    const result = await writer.putRecords(['a', 'b', 'c'].map(record));
    expect(result).toEqual({ failed: [{ index: 1, errorCode: 'InternalFailure' }] });
    expect(calls).toHaveLength(3);
    expect(sleeps).toEqual([100, 200]);
  });

  it('Q-697 AC3 a throttled call is retried; one still failing reports its records', async () => {
    const throttled = writerWith((records, call) =>
      call === 1 ? awsError('ThrottlingException', 400) : ok(records.length),
    );
    expect(await throttled.writer.putRecords([record('a')])).toEqual({ failed: [] });
    expect(throttled.calls).toHaveLength(2);
    const down = writerWith(() => awsError('ServiceUnavailableException', 503));
    expect(await down.writer.putRecords([record('a'), record('b')])).toEqual({
      failed: [
        { index: 0, errorCode: 'ServiceUnavailableException' },
        { index: 1, errorCode: 'ServiceUnavailableException' },
      ],
    });
  });

  it('Q-697 AC3 a refused call throws a typed error that names no request content', async () => {
    for (const [name, status, code] of [
      ['ResourceNotFoundException', 400, 'CONFIG_INVALID'],
      ['AccessDeniedException', 403, 'INTERNAL'],
    ] as const) {
      const { writer, calls } = writerWith(() => awsError(name, status));
      const error = await writer.putRecords([record('secret-row')]).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(SpurError);
      expect(error).toMatchObject({ code, details: { errorName: name } });
      expect(JSON.stringify(error)).not.toContain('secret-row');
      expect(calls).toHaveLength(1);
    }
  });

  it('Q-697 AC3 a record over the per-record limit is reported, never sent', async () => {
    const { writer, calls } = writerWith();
    const big = new Uint8Array(FIREHOSE_MAX_RECORD_BYTES + 1);
    expect(await writer.putRecords([record('a'), big])).toEqual({
      failed: [{ index: 1, errorCode: 'RecordTooLarge' }],
    });
    expect(calls.map((c) => c.length)).toEqual([1]);
  });

  it('Q-697 AC3 refuses invalid options', () => {
    const client = {} as FirehoseClient;
    expect(() => new FirehoseWriter({ client, streamName: '' })).toThrow(SpurError);
    expect(() => new FirehoseWriter({ client, streamName: 's', maxAttempts: 0 })).toThrow(
      SpurError,
    );
  });
});
