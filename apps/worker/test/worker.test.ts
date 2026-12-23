import type { QueueName } from '@spur/ports';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { sqsHandler } from '../src/sqs.ts';
import { buildWorker, createWorker } from '../src/worker.ts';
import {
  failingAt,
  type LogLine,
  messageIds,
  recordedJobs,
  recordingLog,
  seededAdapters,
  sqsEvent,
} from './support.ts';

const QUEUES: QueueName[] = ['ingest', 'process', 'flush', 'deliver'];
const allFailed = { batchItemFailures: messageIds.map((itemIdentifier) => ({ itemIdentifier })) };

describe('SPUR_RUNTIME', () => {
  it('REQ-ARC-002 AC4 memory builds a worker that serves every queue', async () => {
    const { log, lines } = recordingLog();
    const worker = buildWorker({ SPUR_RUNTIME: 'memory' }, { log, stages: [failingAt()] });
    expect(Object.keys(worker).sort()).toEqual([...QUEUES].sort());
    // The set is empty, so the lease finds no artifact: the stage was reached through its ports.
    expect(await worker.process(recordedJobs())).toEqual([]);
    expect(lines.filter((l) => l.message === 'job.duplicate')).toHaveLength(10);
  });

  it.each(['cloud', '', undefined])(
    'REQ-ARC-002 AC4 an unknown or missing value fails with CONFIG_INVALID: %s',
    (value) => {
      expect(() => buildWorker({ SPUR_RUNTIME: value })).toThrow(
        expect.objectContaining({ code: 'CONFIG_INVALID' }),
      );
    },
  );
});

describe('a queue without a stage', () => {
  it.each(QUEUES)('AC5 %s fails its messages with INTERNAL and logs the queue', async (queue) => {
    const { log, lines } = recordingLog();
    const worker = createWorker(await seededAdapters(), { log, stages: [] });
    expect(await sqsHandler(queue, worker[queue], log)(sqsEvent())).toEqual(allFailed);
    const unserved = lines.filter((l) => l.message === 'job.no_handler');
    expect(unserved).toMatchObject(
      messageIds.map((messageId) => ({ level: 'error', queue, messageId, code: 'INTERNAL' })),
    );
  });
});

describe('Lambda entries', () => {
  let lines: LogLine[];
  const load: Record<QueueName, () => Promise<{ handler: ReturnType<typeof sqsHandler> }>> = {
    ingest: () => import('../src/lambda/ingest.ts'),
    process: () => import('../src/lambda/process.ts'),
    flush: () => import('../src/lambda/flush.ts'),
    deliver: () => import('../src/lambda/deliver.ts'),
  };

  beforeEach(() => {
    vi.resetModules();
    lines = [];
    vi.spyOn(process.stdout, 'write').mockImplementation((text) => {
      lines.push(JSON.parse(String(text)) as LogLine);
      return true;
    });
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it.each(QUEUES)('REQ-ARC-005 AC3 job-%s calls the handler of its own queue', async (queue) => {
    vi.stubEnv('SPUR_RUNTIME', 'memory');
    const { handler } = await load[queue]();
    lines = [];
    await handler({ Records: [{ messageId: 'm1' }] });
    expect(lines).toMatchObject([{ message: 'sqs.malformed_record', queue }]);
    // The empty memory set has none of these artifacts, so with or without a stage on this queue
    // the engine logs one line per job, naming the queue its handler was built for.
    lines = [];
    await handler(sqsEvent());
    expect(lines).toHaveLength(10);
    expect(lines.every((l) => l.queue === queue)).toBe(true);
  });

  it('REQ-ARC-002 the adapter set is built once per container and reused', async () => {
    vi.stubEnv('SPUR_RUNTIME', 'memory');
    const createAdapters = vi.fn((await import('@spur/adapters-local')).createAdapters);
    vi.doMock('@spur/adapters-local', () => ({ createAdapters }));
    try {
      const { handler } = await load.process();
      await handler(sqsEvent());
      await handler(sqsEvent());
      expect(createAdapters).toHaveBeenCalledTimes(1);
    } finally {
      vi.doUnmock('@spur/adapters-local');
    }
  });

  it('REQ-ARC-002 AC4 an entry with an unknown runtime fails at start', async () => {
    vi.stubEnv('SPUR_RUNTIME', 'cloud');
    await expect(load.process()).rejects.toMatchObject({ code: 'CONFIG_INVALID' });
  });
});
