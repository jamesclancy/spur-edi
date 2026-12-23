import type { JobHandler } from '@spur/ports';
import { describe, expect, it, vi } from 'vitest';
import { sqsHandler } from '../src/sqs.ts';
import { createWorker } from '../src/worker.ts';
import {
  channelRegistry,
  failingAt,
  messageIds,
  recordedJobs,
  recordingLog,
  seededAdapters,
  sqsEvent,
  statuses,
} from './support.ts';

const failures = (...ids: (string | undefined)[]) => ({
  batchItemFailures: ids.map((itemIdentifier) => ({ itemIdentifier })),
});

async function processEntry(...failingPositions: number[]) {
  const adapters = await seededAdapters();
  const { log, lines } = recordingLog();
  const worker = createWorker(adapters, {
    channels: channelRegistry(),
    log,
    metrics: () => {},
    stages: [failingAt(...failingPositions)],
  });
  return { adapters, lines, worker, entry: sqsHandler('process', worker.process, log) };
}

describe('SQS event to partial batch response', () => {
  it('REQ-ENG-009 AC1 ten records with two failures return exactly those two ids', async () => {
    const { adapters, entry } = await processEntry(3, 7);
    expect(await entry(sqsEvent())).toEqual(failures(messageIds[3], messageIds[7]));
    const expected = messageIds.map((_, i) => (i === 3 || i === 7 ? 'queued' : 'ok'));
    expect(await statuses(adapters)).toEqual(expected);
  });

  it('REQ-CON-003 AC2 malformed records fail, are logged without their body, and the rest run', async () => {
    const { adapters, entry, lines } = await processEntry();
    const event = sqsEvent();
    const [first, second, third] = event.Records;
    if (!first || !second || !third) throw new Error('fixture too short');
    first.body = 'UNB+SECRET-PAYLOAD';
    Reflect.deleteProperty(second.attributes, 'ApproximateReceiveCount');
    third.attributes.ApproximateReceiveCount = 'SECRET-COUNT';

    expect(await entry(event)).toEqual(failures(...messageIds.slice(0, 3)));
    expect((await statuses(adapters)).slice(2, 5)).toEqual(['queued', 'ok', 'ok']);
    const malformed = lines.filter((l) => l.message === 'sqs.malformed_record');
    const paths = [
      'body',
      'attributes.ApproximateReceiveCount',
      'attributes.ApproximateReceiveCount',
    ];
    expect(malformed).toMatchObject(
      paths.map((path, i) => ({
        level: 'error',
        queue: 'process',
        messageId: messageIds[i],
        tenantId: null,
        issues: [{ path }],
      })),
    );
    expect(JSON.stringify(lines)).not.toContain('SECRET');
    expect(JSON.stringify(malformed)).not.toContain('traceparent');
  });

  it('REQ-CON-003 AC2 a batch of malformed records only does not call the handler', async () => {
    const handler = vi.fn<JobHandler>(async () => []);
    const event = { Records: [{ messageId: 'm1' }] };
    expect(await sqsHandler('ingest', handler, recordingLog().log)(event)).toEqual(failures('m1'));
    expect(handler).not.toHaveBeenCalled();
  });

  it.each([null, {}, { Records: [{ messageId: '', body: '{}' }] }])(
    'REQ-CON-003 AC2 an event whose records cannot be named is refused as a whole: %j',
    async (event) => {
      const handler = vi.fn<JobHandler>(async () => []);
      const { log, lines } = recordingLog();
      await expect(sqsHandler('ingest', handler, log)(event)).rejects.toMatchObject({
        code: 'INTERNAL',
      });
      expect(handler).not.toHaveBeenCalled();
      expect(lines).toMatchObject([{ message: 'sqs.invalid_event', queue: 'ingest' }]);
    },
  );

  it('REQ-ARC-005 AC3 the entry and a direct call give the same result', async () => {
    const viaLambda = await processEntry(1, 8);
    const direct = await processEntry(1, 8);
    const response = await viaLambda.entry(sqsEvent());
    const failed = await direct.worker.process(recordedJobs());
    expect(failed).toEqual([messageIds[1], messageIds[8]]);
    expect(response).toEqual(failures(...failed));
    expect(await statuses(viaLambda.adapters)).toEqual(await statuses(direct.adapters));
    expect(viaLambda.lines).toEqual(direct.lines);
  });

  it('REQ-ARC-005 AC3 the entry hands over the message id, receive count and job unchanged', async () => {
    const handler = vi.fn<JobHandler>(async () => []);
    await sqsHandler('process', handler, recordingLog().log)(sqsEvent());
    expect(handler.mock.calls).toEqual([[recordedJobs()]]);
  });

  it('REQ-ENG-009 a rejected handler fails the whole batch without logging its message', async () => {
    const { log, lines } = recordingLog();
    const handler: JobHandler = async () => {
      throw new Error('SECRET-PAYLOAD');
    };
    expect(await sqsHandler('process', handler, log)(sqsEvent())).toEqual(failures(...messageIds));
    expect(lines).toMatchObject([{ message: 'sqs.handler_failed', code: 'INTERNAL' }]);
    expect(JSON.stringify(lines)).not.toContain('SECRET');
  });
});
