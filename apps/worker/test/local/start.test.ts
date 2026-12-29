import { createServer } from 'node:net';
import * as engine from '@spur/engine';
import type { JobHandler, QueueName, ReceivedJob } from '@spur/ports';
import { describe, expect, it, vi } from 'vitest';
import { parseLocalWorkerEnv, startLocalWorker } from '../../src/local/index.ts';
import { buildWorker } from '../../src/worker.ts';
import { channelRegistry } from '../support.ts';
import { demoSetup, memoryRuntime, silentLog, startDemoWorker, TENANT } from './support.ts';

vi.mock('@spur/engine', async (original) => {
  const actual = await original<typeof import('@spur/engine')>();
  // Each handler is a spy, so a test can see which ones a consumer calls.
  const createEngineHandlers: typeof actual.createEngineHandlers = (...args) => {
    const h = actual.createEngineHandlers(...args);
    return {
      ingest: vi.fn(h.ingest),
      process: vi.fn(h.process),
      flush: vi.fn(h.flush),
      deliver: vi.fn(h.deliver),
      large: vi.fn(h.large),
      webhook: vi.fn(h.webhook),
    };
  };
  return { ...actual, createEngineHandlers: vi.fn(createEngineHandlers) };
});

/** An endpoint on a port nothing listens on. */
async function closedEndpoint(): Promise<string> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  await new Promise((resolve) => server.close(resolve));
  if (address === null || typeof address === 'string') throw new Error('no port');
  return `http://127.0.0.1:${address.port}`;
}

describe('startLocalWorker (WP-310)', () => {
  it('AC6 REQ-ARC-002 SPUR_RUNTIME=local with a missing service fails at start naming it', async () => {
    const down = await closedEndpoint();
    const start = startLocalWorker(
      {
        SPUR_RUNTIME: 'local',
        SPUR_DYNAMODB_ENDPOINT: down,
        SPUR_S3_ENDPOINT: down,
        SPUR_SQS_ENDPOINT: down,
        SPUR_OPENSEARCH_URL: down,
      },
      { log: silentLog, startTimeoutMs: 3_000 },
    );
    await expect(start).rejects.toMatchObject({ code: 'INTERNAL' });
    const message = await start.then(
      () => '',
      (e: Error) => e.message,
    );
    for (const name of [
      'DynamoDB Local',
      'SPUR_DYNAMODB_ENDPOINT',
      'S3',
      'SPUR_S3_ENDPOINT',
      'SQS (ElasticMQ)',
      'OpenSearch',
    ]) {
      expect(message).toContain(name);
    }
  });

  it('REQ-ARC-002 refuses a runtime other than local or memory, and bad concurrency', () => {
    expect(() => parseLocalWorkerEnv({})).toThrow(/SPUR_RUNTIME/);
    expect(() => parseLocalWorkerEnv({ SPUR_RUNTIME: 'aws' })).toThrow(/SPUR_RUNTIME/);
    expect(() =>
      parseLocalWorkerEnv({ SPUR_RUNTIME: 'memory', SPUR_WORKER_PROCESS_CONCURRENCY: '0' }),
    ).toThrow(/SPUR_WORKER_PROCESS_CONCURRENCY/);
    expect(parseLocalWorkerEnv({ SPUR_RUNTIME: 'memory' })).toMatchObject({
      SPUR_WORKER_PROCESS_CONCURRENCY: 2,
      SPUR_WORKER_TENANTS: [TENANT, '01940000-0000-7000-8000-000000000002'],
    });
  });

  it('CR-044 the large queue runs one job at a time by default, and the caps are validated at start', async () => {
    expect(parseLocalWorkerEnv({ SPUR_RUNTIME: 'memory' }).SPUR_WORKER_LARGE_CONCURRENCY).toBe(1);
    const setup = await demoSetup({ SPUR_MAX_FILE_BYTES: '100', SPUR_LARGE_FILE_MAX_BYTES: '99' });
    await expect(startDemoWorker(setup)).rejects.toMatchObject({ code: 'CONFIG_INVALID' });
  });

  it('CR-035 AC13 SPUR_STALE_QUEUED_SECONDS lowers the age limit locally and must be a positive integer', () => {
    expect(
      parseLocalWorkerEnv({ SPUR_RUNTIME: 'memory' }).SPUR_STALE_QUEUED_SECONDS,
    ).toBeUndefined();
    expect(
      parseLocalWorkerEnv({ SPUR_RUNTIME: 'memory', SPUR_STALE_QUEUED_SECONDS: '60' }),
    ).toMatchObject({ SPUR_STALE_QUEUED_SECONDS: 60 });
    for (const value of ['0', '-5', '1.5', 'soon']) {
      expect(() =>
        parseLocalWorkerEnv({ SPUR_RUNTIME: 'memory', SPUR_STALE_QUEUED_SECONDS: value }),
      ).toThrow(expect.objectContaining({ code: 'CONFIG_INVALID' }));
    }
  });

  it('WP-310 under memory without a publisher it needs SPUR_DATABASE_URL', async () => {
    const setup = await demoSetup();
    await expect(startLocalWorker(setup.env, { log: silentLog })).rejects.toMatchObject({
      code: 'CONFIG_INVALID',
      details: { variable: 'SPUR_DATABASE_URL' },
    });
  });

  it('WP-310 a tenant without a snapshot is skipped with a warning', async () => {
    const setup = await demoSetup();
    const warn = vi.fn();
    const worker = await startDemoWorker(setup, {
      log: { ...silentLog, warn },
      publishSnapshots: async () => {},
    });
    expect(worker.sources.channels).toEqual([]);
    expect(warn).toHaveBeenCalledWith(
      'worker.no_snapshot',
      expect.objectContaining({ tenantId: TENANT }),
    );
  });

  it('AC7 REQ-ARC-005 the local entry consumes with the handlers the Lambda entries use', async () => {
    const createEngineHandlers = vi.mocked(engine.createEngineHandlers);
    createEngineHandlers.mockClear();
    // The Lambda container's path: buildWorker over the environment's adapter set.
    buildWorker({ SPUR_RUNTIME: 'memory' }, { channels: channelRegistry(), log: silentLog });
    const lambda = createEngineHandlers.mock.calls[0];

    const setup = await demoSetup();
    const runtime = await memoryRuntime(setup);
    const start = vi.spyOn(runtime.adapters.consumer, 'start');
    await startDemoWorker(setup, { runtime });
    const local = createEngineHandlers.mock.calls[1];
    expect(createEngineHandlers).toHaveBeenCalledTimes(2);
    // The same stage list (the engine's default) and the same dependency shape.
    expect(local?.[1]).toBe(lambda?.[1]);
    expect(Object.keys(local?.[0] ?? {}).sort()).toEqual(Object.keys(lambda?.[0] ?? {}).sort());
    expect(local?.[0].adapters).toBe(runtime.adapters);

    // The consumer's handlers call through to the engine's.
    const engineHandlers = createEngineHandlers.mock.results[1]?.value as Record<
      QueueName,
      JobHandler
    >;
    const consumed = start.mock.calls[0]?.[0];
    const received: ReceivedJob = {
      messageId: 'm1',
      receiveCount: 1,
      job: {
        tenantId: TENANT,
        artifactId: '01900000-0000-7000-8000-000000000009',
        stage: 'enveloped',
        attempt: 0,
        runId: '01900000-0000-7000-8000-000000000002',
        traceparent: '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01',
      },
    };
    await consumed?.deliver([received]);
    expect(engineHandlers.deliver).toHaveBeenCalledWith([received]);
    // CR-044: the local worker consumes `large` with the engine's handler too.
    await consumed?.large([received]);
    expect(engineHandlers.large).toHaveBeenCalledWith([received]);
  });
});
