import type { DocumentJob, WebhookJob } from '@spur/domain';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { JobConsumer, JobHandler, JobQueue, QueueName, ReceivedJob } from '../src/index.ts';
import {
  type AdapterCleanup,
  type AdapterFactory,
  eventually,
  expectSpurError,
  sleep,
} from './helpers.ts';

export interface JobQueueHarness {
  queue: JobQueue;
  consumer: JobConsumer;
  /** Seconds before a received but unacknowledged message is delivered again. */
  visibilityTimeoutSeconds: number;
  /** Moves the queue's clock forward (a test clock locally, a real wait elsewhere). */
  advanceSeconds(seconds: number): Promise<void>;
  /** Raw message bodies moved to the dead-letter queue of `queue`. */
  deadLetters(queue: QueueName): Promise<string[]>;
  /** Puts a raw body on a queue without validation, to prove receive-side validation. */
  sendRaw?: (queue: QueueName, body: string) => Promise<void>;
}

const TENANT = '0190a000-0000-7000-8000-000000000001';
const RUN = '0190a000-0000-7000-8000-0000000000f1';
const TRACEPARENT = '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01';

export function makeJob(n: number): DocumentJob {
  return {
    tenantId: TENANT,
    artifactId: `0190a000-0000-7000-8000-${n.toString(16).padStart(12, '0')}`,
    stage: 'received',
    attempt: 0,
    runId: RUN,
    traceparent: TRACEPARENT,
  };
}

/** A `webhook` job of one event (CR-092 section 2). */
export function makeWebhookJob(n: number): WebhookJob {
  const artifactId = `0190a000-0000-7000-8000-${n.toString(16).padStart(12, '0')}`;
  return {
    type: 'webhook',
    tenantId: TENANT,
    subscriptionId: '0190a000-0000-7000-8000-0000000000e1',
    attempt: 0,
    firstAttemptAt: '2026-12-29T10:00:00.000Z',
    events: [
      {
        id: '5b3f0b5e-8a2c-5d1e-9f40-1a2b3c4d5e6f',
        type: 'sent',
        at: '2026-12-29T10:00:00.000Z',
        artifactId,
        kind: 'file',
        direction: 'out',
        toPartner: 'ACME',
        messageType: '810',
        stage: 'sent',
        status: 'ok',
        ackState: 'expected',
        test: false,
      },
    ],
  };
}

interface Recorder {
  batches: ReceivedJob[][];
  handlers: Record<QueueName, JobHandler>;
  received(): ReceivedJob[];
}

function recorder(queue: QueueName, fail: (job: ReceivedJob) => boolean = () => false): Recorder {
  const batches: ReceivedJob[][] = [];
  const handler: JobHandler = async (batch) => {
    batches.push(batch);
    return batch.filter(fail).map((j) => j.messageId);
  };
  const idle: JobHandler = async () => [];
  return {
    batches,
    handlers: {
      ingest: idle,
      process: idle,
      flush: idle,
      deliver: idle,
      large: idle,
      webhook: idle,
      [queue]: handler,
    },
    received: () => batches.flat(),
  };
}

/** REQ-ARC-003 shared JobQueue and JobConsumer suite (REQ-ENG-002, REQ-ENG-009, section 4). */
export function describeJobQueue(
  name: string,
  makeAdapter: AdapterFactory<JobQueueHarness>,
  cleanup: AdapterCleanup<JobQueueHarness> = async () => {},
): void {
  describe(`REQ-ARC-003 JobQueue contract: ${name}`, () => {
    let h: JobQueueHarness;
    let stop: (() => Promise<void>) | undefined;
    const start = async (r: Recorder): Promise<void> => {
      stop = await h.consumer.start(r.handlers);
    };
    beforeEach(async () => {
      h = await makeAdapter();
    });
    afterEach(async () => {
      await stop?.();
      stop = undefined;
      await cleanup(h);
    });

    it('REQ-ENG-009 delivers a batch send of 10 jobs in batches of at most 10', async () => {
      const r = recorder('process');
      await start(r);
      const jobs = Array.from({ length: 10 }, (_, i) => makeJob(i + 1));
      await h.queue.send('process', jobs);
      await eventually(() => expect(r.received()).toHaveLength(10));
      expect(
        r
          .received()
          .map((j) => j.job as DocumentJob)
          .sort((a, b) => a.artifactId.localeCompare(b.artifactId)),
      ).toEqual(jobs);
      expect(r.batches.every((b) => b.length <= 10)).toBe(true);
      expect(r.received().every((j) => j.receiveCount === 1)).toBe(true);
    });

    it('REQ-ENG-009 splits or rejects a send above 10 jobs', async () => {
      const r = recorder('ingest');
      await start(r);
      const jobs = Array.from({ length: 23 }, (_, i) => makeJob(i + 1));
      const sent = await h.queue.send('ingest', jobs).then(
        () => true,
        (e: unknown) => e,
      );
      if (sent === true) {
        await eventually(() => expect(r.received()).toHaveLength(23));
        expect(r.batches.every((b) => b.length <= 10)).toBe(true);
      } else {
        expect((sent as Error).name).toBe('SpurError');
        await sleep(50);
        expect(r.received()).toHaveLength(0);
      }
    });

    it('section 4 delays delivery by delaySeconds', async () => {
      const r = recorder('deliver');
      await start(r);
      await h.queue.send('deliver', [makeJob(1)], { delaySeconds: 60 });
      await sleep(50);
      expect(r.received()).toHaveLength(0);
      await h.advanceSeconds(61);
      await eventually(() => expect(r.received()).toHaveLength(1));
    });

    it('section 4 rejects delaySeconds outside 0 to 900', async () => {
      await expectSpurError(
        h.queue.send('deliver', [makeJob(1)], { delaySeconds: 901 }),
        'CONFIG_INVALID',
      );
      await expectSpurError(
        h.queue.send('deliver', [makeJob(1)], { delaySeconds: -1 }),
        'CONFIG_INVALID',
      );
    });

    it('REQ-ENG-009 redelivers only the jobs a handler reports as failed', async () => {
      const failing = makeJob(2).artifactId;
      const r = recorder(
        'process',
        (j) => (j.job as DocumentJob).artifactId === failing && j.receiveCount === 1,
      );
      await start(r);
      await h.queue.send('process', [makeJob(1), makeJob(2), makeJob(3)]);
      await eventually(() => expect(r.received()).toHaveLength(3));
      await h.advanceSeconds(h.visibilityTimeoutSeconds + 1);
      await eventually(() => expect(r.received()).toHaveLength(4));
      const last = r.received()[3];
      expect(last?.job).toMatchObject({ artifactId: failing });
      expect(last?.receiveCount).toBe(2);
      await h.advanceSeconds(h.visibilityTimeoutSeconds + 1);
      await sleep(50);
      expect(r.received()).toHaveLength(4);
    });

    it('section 4 moves a job to the DLQ after 5 receives', async () => {
      const r = recorder('flush', () => true);
      await start(r);
      await h.queue.send('flush', [makeJob(7)]);
      for (let receive = 1; receive <= 5; receive++) {
        await eventually(() => expect(r.received()).toHaveLength(receive));
        await h.advanceSeconds(h.visibilityTimeoutSeconds + 1);
      }
      await eventually(async () => expect(await h.deadLetters('flush')).toHaveLength(1));
      await sleep(50);
      expect(r.received()).toHaveLength(5);
      expect(r.received().map((j) => j.receiveCount)).toEqual([1, 2, 3, 4, 5]);
      const [body] = await h.deadLetters('flush');
      expect(JSON.parse(body ?? '{}')).toEqual(makeJob(7));
    });

    it('REQ-ARC-003 CR-044 delivers a large job only to the large handler', async () => {
      const r = recorder('large');
      const others = recorder('process');
      r.handlers.process = others.handlers.process;
      await start(r);
      await h.queue.send('large', [makeJob(1)]);
      await eventually(() => expect(r.received()).toHaveLength(1));
      expect(r.received()[0]?.job).toEqual(makeJob(1));
      expect(r.received()[0]?.receiveCount).toBe(1);
      await sleep(50);
      expect(others.received()).toHaveLength(0);
    });

    it('REQ-ARC-003 CR-044 moves a large job to its DLQ after 5 receives', async () => {
      const r = recorder('large', () => true);
      await start(r);
      await h.queue.send('large', [makeJob(8)]);
      for (let receive = 1; receive <= 5; receive++) {
        await eventually(() => expect(r.received()).toHaveLength(receive));
        await h.advanceSeconds(h.visibilityTimeoutSeconds + 1);
      }
      await eventually(async () => expect(await h.deadLetters('large')).toHaveLength(1));
      const [body] = await h.deadLetters('large');
      expect(JSON.parse(body ?? '{}')).toEqual(makeJob(8));
    });

    it('REQ-ARC-003 CR-092 WP-812 AC7 accepts a webhook job and delivers it only to the webhook handler', async () => {
      const r = recorder('webhook');
      const others = recorder('deliver');
      r.handlers.deliver = others.handlers.deliver;
      await start(r);
      await h.queue.send('webhook', [makeWebhookJob(1), makeWebhookJob(2)]);
      await eventually(() => expect(r.received()).toHaveLength(2));
      expect(r.received().map((j) => j.job)).toEqual(
        expect.arrayContaining([makeWebhookJob(1), makeWebhookJob(2)]),
      );
      await sleep(50);
      expect(others.received()).toHaveLength(0);
    });

    it('REQ-ARC-003 CR-092 WP-812 AC7 rejects a webhook job that breaks its schema', async () => {
      const job = makeWebhookJob(1);
      const tooMany = { ...job, events: Array.from({ length: 201 }, () => job.events[0]) };
      await expectSpurError(h.queue.send('webhook', [tooMany as WebhookJob]), 'CONFIG_INVALID');
    });

    it('REQ-ENG-002 a handler that throws fails its whole batch', async () => {
      // A queue may split one send across batches (ElasticMQ hands a two-job send to a waiting
      // long poll as two batches), so every batch throws on first receive. A job acked from a
      // batch that threw is never redelivered.
      const r = recorder('process');
      r.handlers.process = async (batch) => {
        r.batches.push(batch);
        if (batch.some((j) => j.receiveCount === 1)) throw new Error('boom');
        return [];
      };
      await start(r);
      await h.queue.send('process', [makeJob(1), makeJob(2)]);
      await eventually(() => expect(r.received()).toHaveLength(2));
      await h.advanceSeconds(h.visibilityTimeoutSeconds + 1);
      await eventually(() => expect(r.received()).toHaveLength(4));
      const receives = r
        .received()
        .map((j) => `${(j.job as DocumentJob).artifactId}#${j.receiveCount}`)
        .sort();
      const [one, two] = [makeJob(1).artifactId, makeJob(2).artifactId];
      expect(receives).toEqual([`${one}#1`, `${one}#2`, `${two}#1`, `${two}#2`]);
      await sleep(50);
      expect(r.received()).toHaveLength(4);
    });

    it('REQ-ENG-002 rejects a malformed job on send with SpurError', async () => {
      const r = recorder('ingest');
      await start(r);
      const bad = { ...makeJob(1), stage: 'nowhere' } as unknown as DocumentJob;
      const extra = { ...makeJob(2), payload: 'x' } as unknown as DocumentJob;
      await expectSpurError(h.queue.send('ingest', [makeJob(3), bad]), 'CONFIG_INVALID');
      await expectSpurError(h.queue.send('ingest', [extra]), 'CONFIG_INVALID');
      await expectSpurError(h.queue.send('nowhere' as QueueName, [makeJob(4)]), 'CONFIG_INVALID');
      await sleep(50);
      expect(r.received()).toHaveLength(0);
    });

    it('REQ-ENG-002 a malformed message on receive never reaches the handler', async (ctx) => {
      if (h.sendRaw === undefined) ctx.skip();
      const r = recorder('ingest');
      await start(r);
      await h.sendRaw?.('ingest', '{"tenantId":"not-a-uuid"}');
      await h.sendRaw?.('ingest', 'not json');
      await h.queue.send('ingest', [makeJob(1)]);
      await eventually(() => expect(r.received()).toHaveLength(1));
      await eventually(async () => expect(await h.deadLetters('ingest')).toHaveLength(2));
      expect(r.received()[0]?.job).toEqual(makeJob(1));
    });

    it('REQ-ENG-009 stops consuming when the stop function resolves', async () => {
      const r = recorder('deliver');
      await start(r);
      await stop?.();
      stop = undefined;
      await h.queue.send('deliver', [makeJob(1)]);
      await sleep(50);
      expect(r.received()).toHaveLength(0);
    });
  });
}
