import { makeWebhookJob } from '@spur/ports/contract';
import { describe, expect, it } from 'vitest';
import { createWebhookStub } from '../src/webhook.ts';
import { createWorker } from '../src/worker.ts';
import { channelRegistry, recordingLog, seededAdapters } from './support.ts';

describe('webhook queue stub (CR-092, until WP-813)', () => {
  it('REQ-API-016 WP-812 the worker serves the webhook queue without the engine warning', async () => {
    const { log, lines } = recordingLog();
    const worker = createWorker(await seededAdapters(), { channels: channelRegistry(), log });
    expect(Object.keys(worker)).toContain('webhook');
    expect(lines.filter((l) => l.message === 'engine.queue_without_handler')).toEqual([]);
  });

  it('REQ-API-016 WP-812 the stub fails every job, so nothing is lost, and logs ids only', async () => {
    const { log, lines } = recordingLog();
    const handler = createWebhookStub(log);
    const job = makeWebhookJob(1);
    const failed = await handler([
      { messageId: 'm1', receiveCount: 1, job },
      { messageId: 'm2', receiveCount: 2, job: makeWebhookJob(2) },
    ]);
    expect(failed).toEqual(['m1', 'm2']);
    expect(lines.filter((l) => l.message === 'webhook.delivery_unavailable')).toMatchObject([
      { level: 'warn', messageId: 'm1', subscriptionId: job.subscriptionId, events: 1 },
      { level: 'warn', messageId: 'm2', subscriptionId: job.subscriptionId, events: 1 },
    ]);
    // REQ-CON-008: no event content in the log.
    expect(JSON.stringify(lines)).not.toContain('ACME');
  });

  it('REQ-API-016 WP-812 a document job on the webhook queue is logged and acknowledged', async () => {
    const { log, lines } = recordingLog();
    const { events: _events, type: _type, subscriptionId: _s, ...rest } = makeWebhookJob(1);
    const job = { ...rest, artifactId: rest.tenantId, stage: 'received' as const };
    const doc = { ...job, runId: rest.tenantId, traceparent: '00-1-2-01' };
    expect(await createWebhookStub(log)([{ messageId: 'm1', receiveCount: 1, job: doc }])).toEqual(
      [],
    );
    expect(lines).toMatchObject([{ level: 'error', message: 'job.invalid', queue: 'webhook' }]);
  });
});
