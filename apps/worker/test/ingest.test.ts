import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { registerLocaldirChannel } from '@spur/channels';
import { createEngineHandlers, scheduleTarget, tickRunId } from '@spur/engine';
import type { CompiledChannel } from '@spur/ports';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { sqsHandler } from '../src/sqs.ts';
import { createWorker } from '../src/worker.ts';
import { channelRegistry, type LogLine, recordingLog, seededAdapters, TENANT } from './support.ts';

const CHANNEL = '01900000-0000-7000-8000-0000000000c1';

let folder: string;
beforeEach(async () => {
  folder = await mkdtemp(join(tmpdir(), 'spur-ingest-'));
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await rm(folder, { recursive: true, force: true });
});

const polledChannel = (): CompiledChannel => ({
  id: CHANNEL,
  code: 'POLLED',
  name: 'Polled',
  direction: 'in',
  type: 'localdir',
  settings: { folder, minAgeSeconds: 0, postAction: 'delete' },
  scheduleCron: '*/1 * * * *',
  timezone: 'UTC',
  archive: false,
});

function localdirChannels() {
  const channels = channelRegistry();
  registerLocaldirChannel(channels);
  return channels;
}

describe('the ingest queue (WP-309c)', () => {
  it('REQ-ARC-005 WP-309c AC1 the worker serves ingest with the tick handler', async () => {
    const adapters = await seededAdapters([polledChannel()]);
    await writeFile(join(folder, 'orders.edi'), 'UNA:+.? ');
    const { log, lines } = recordingLog();
    const worker = createWorker(adapters, { channels: localdirChannels(), log, metrics: () => {} });
    const messageId = randomUUID();

    expect(
      await worker.ingest([{ messageId, receiveCount: 1, job: scheduleTarget(TENANT, CHANNEL) }]),
    ).toEqual([]);

    const runId = tickRunId(CHANNEL, messageId);
    expect(await adapters.tracking.getRun(TENANT, runId)).toMatchObject({ trigger: 'schedule' });
    expect(lines).toContainEqual(
      expect.objectContaining({ message: 'ingest.tick_done', run: true, received: 1 }),
    );
    // The tick handler serves the queue, so the engine's warning about it is not logged.
    expect(lines.map((l) => l.message)).not.toContain('engine.queue_without_handler');
  });

  it('REQ-ARC-005 WP-309c AC1 the stage handlers alone fail the tick, as before this change', async () => {
    const adapters = await seededAdapters([polledChannel()]);
    const { log } = recordingLog();
    const handlers = createEngineHandlers({
      adapters,
      channels: localdirChannels(),
      log,
      metrics: () => {},
    });
    const messageId = randomUUID();
    expect(
      await handlers.ingest([{ messageId, receiveCount: 1, job: scheduleTarget(TENANT, CHANNEL) }]),
    ).toEqual([messageId]);
  });

  it('REQ-ARC-005 REQ-ENG-009 WP-309c AC2 job-ingest and createWorker give the same batchItemFailures', async () => {
    const tick = scheduleTarget(TENANT, CHANNEL);
    const event = {
      Records: [
        // No snapshot in an empty memory set: the poll fails and the message comes back.
        {
          messageId: 'tick',
          body: JSON.stringify(tick),
          attributes: { ApproximateReceiveCount: '1' },
        },
        // Not a job: acknowledged and logged.
        {
          messageId: 'invalid',
          body: JSON.stringify({ tenantId: TENANT }),
          attributes: { ApproximateReceiveCount: '1' },
        },
        // A stage the ingest queue does not serve.
        {
          messageId: 'stage',
          body: JSON.stringify({ ...tick, stage: 'parsed' }),
          attributes: { ApproximateReceiveCount: '1' },
        },
      ],
    };

    const lines: LogLine[] = [];
    vi.spyOn(process.stdout, 'write').mockImplementation((text) => {
      lines.push(JSON.parse(String(text)) as LogLine);
      return true;
    });
    vi.stubEnv('SPUR_RUNTIME', 'memory');
    vi.resetModules();
    const { handler } = await import('../src/lambda/ingest.ts');
    const lambda = await handler(event);

    const { log } = recordingLog();
    const { createAdapters } = await import('@spur/adapters-local');
    const worker = createWorker(createAdapters('memory', {}), { channels: channelRegistry(), log });
    const direct = await sqsHandler('ingest', worker.ingest, log)(event);

    expect(direct).toEqual({
      batchItemFailures: [{ itemIdentifier: 'tick' }, { itemIdentifier: 'stage' }],
    });
    expect(lambda).toEqual(direct);
    expect(lines.every((l) => l.queue === 'ingest')).toBe(true);
  });
});
