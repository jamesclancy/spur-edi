import { randomUUID } from 'node:crypto';
import type { OutboundChannelAdapter } from '@spur/channels';
import type { QueueName } from '@spur/ports';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { sqsHandler } from '../src/sqs.ts';
import { buildWorker, createWorker } from '../src/worker.ts';
import {
  channelRegistry,
  failingAt,
  type LogLine,
  messageIds,
  RUN,
  recordedJobs,
  recordingLog,
  seededAdapters,
  sqsEvent,
  TENANT,
} from './support.ts';

/** The queues with a Lambda entry; `large` runs as a Fargate task (CR-044). */
const LAMBDA_QUEUES = ['ingest', 'process', 'flush', 'deliver'] as const;
const QUEUES: QueueName[] = [...LAMBDA_QUEUES, 'large', 'webhook'];
const allFailed = { batchItemFailures: messageIds.map((itemIdentifier) => ({ itemIdentifier })) };

describe('SPUR_RUNTIME', () => {
  it('REQ-ARC-002 AC4 memory builds a worker that serves every queue', async () => {
    const { log, lines } = recordingLog();
    const worker = buildWorker(
      { SPUR_RUNTIME: 'memory' },
      {
        channels: channelRegistry(),
        log,
        stages: [failingAt()],
      },
    );
    expect(Object.keys(worker).sort()).toEqual([...QUEUES].sort());
    // The set is empty, so the lease finds no artifact: the stage was reached through its ports.
    expect(await worker.process(recordedJobs())).toEqual([]);
    expect(lines.filter((l) => l.message === 'job.duplicate')).toHaveLength(10);
  });

  it.each(['cloud', '', undefined])(
    'REQ-ARC-002 AC4 an unknown or missing value fails with CONFIG_INVALID: %s',
    (value) => {
      expect(() => buildWorker({ SPUR_RUNTIME: value }, { channels: channelRegistry() })).toThrow(
        expect.objectContaining({ code: 'CONFIG_INVALID' }),
      );
    },
  );

  it('CR-048 SPUR_LARGE_ATTEMPT_LIMIT must be a positive whole number', () => {
    const env = { SPUR_RUNTIME: 'memory', SPUR_LARGE_ATTEMPT_LIMIT: '0' };
    expect(() => buildWorker(env, { channels: channelRegistry() })).toThrow(
      expect.objectContaining({ code: 'CONFIG_INVALID' }),
    );
    const ok = { ...env, SPUR_LARGE_ATTEMPT_LIMIT: '2' };
    expect(Object.keys(buildWorker(ok, { channels: channelRegistry() }))).toContain('large');
  });
});

describe('a queue without a stage', () => {
  // `ingest` is served by the tick handler whatever the stage list (WP-309c, ingest.test.ts), and
  // `webhook` by its own handler (webhook.test.ts).
  it.each(QUEUES.filter((q) => q !== 'ingest' && q !== 'webhook'))(
    'AC5 %s fails its messages with INTERNAL and logs the queue',
    async (queue) => {
      const { log, lines } = recordingLog();
      const worker = createWorker(await seededAdapters(), {
        channels: channelRegistry(),
        log,
        stages: [],
      });
      expect(await sqsHandler(queue, worker[queue], log)(sqsEvent())).toEqual(allFailed);
      const unserved = lines.filter((l) => l.message === 'job.no_handler');
      expect(unserved).toMatchObject(
        messageIds.map((messageId) => ({ level: 'error', queue, messageId, code: 'INTERNAL' })),
      );
    },
  );
});

describe('delivery', () => {
  it("REQ-ARC-002 the deliver stage gets the caller's channel registry and the adapter set's secrets", async () => {
    const id = randomUUID();
    const channelId = randomUUID();
    const key = `t/${TENANT}/out/2026/12/23/${id}`;
    const adapters = await seededAdapters([
      {
        id: channelId,
        code: 'OUT',
        name: 'Outbound',
        direction: 'out',
        type: 'fake',
        settings: {},
        secretRef: 'channel/out',
        timezone: 'UTC',
        archive: false,
      },
    ]);
    await adapters.secrets.put('channel/out', { password: 'SECRET-VALUE' });
    await adapters.blobs.put(key, Buffer.from('ISA'), {
      tenantId: TENANT,
      artifactId: id,
      contentType: 'application/edi-x12',
    });
    await adapters.tracking.createArtifact(TENANT, {
      id,
      kind: 'file',
      direction: 'out',
      stage: 'enveloped',
      runId: RUN,
      channelId,
      blob: { key },
    });

    const send = vi.fn<OutboundChannelAdapter<Record<string, never>>['send']>(
      async ({ clock }, { filename, size }) => ({
        remoteName: filename,
        bytes: size,
        startedAt: clock.now(),
        completedAt: clock.now(),
      }),
    );
    const channels = channelRegistry();
    channels.registerOutbound({
      type: 'fake',
      settings: z.strictObject({}),
      secretFields: [{ name: 'password', required: true }],
      supportsRename: false,
      send,
      test: async () => ({ ok: true, latencyMs: null, errorCode: null, message: null }),
    });
    const { log, lines } = recordingLog();
    const worker = createWorker(adapters, { channels, log, metrics: () => {} });
    const job = { ...recordedJobs()[0]?.job, artifactId: id, stage: 'enveloped' };
    const event = {
      Records: [
        {
          messageId: 'm1',
          body: JSON.stringify(job),
          attributes: { ApproximateReceiveCount: '1' },
        },
      ],
    };

    expect(await sqsHandler('deliver', worker.deliver, log)(event)).toEqual({
      batchItemFailures: [],
    });
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0]?.[3]).toEqual({ password: 'SECRET-VALUE' });
    expect(await adapters.tracking.getArtifact(TENANT, id)).toMatchObject({
      stage: 'sent',
      status: 'ok',
    });
    expect(JSON.stringify(lines)).not.toContain('SECRET');
  });
});

describe('Lambda entries', () => {
  let lines: LogLine[];
  const load: Record<
    (typeof LAMBDA_QUEUES)[number],
    () => Promise<{ handler: ReturnType<typeof sqsHandler> }>
  > = {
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

  it.each(LAMBDA_QUEUES)(
    'REQ-ARC-005 AC3 job-%s calls the handler of its own queue',
    async (queue) => {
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
    },
  );

  it('Q-691 WP-602 poll-channel is the ingest queue handler', async () => {
    vi.stubEnv('SPUR_RUNTIME', 'memory');
    const pollChannel = await import('../src/lambda/poll-channel.ts');
    const ingest = await import('../src/lambda/ingest.ts');
    expect(pollChannel.handler).toBe(ingest.handler);
    lines = [];
    await pollChannel.handler({ Records: [{ messageId: 'm1' }] });
    expect(lines).toMatchObject([{ message: 'sqs.malformed_record', queue: 'ingest' }]);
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
