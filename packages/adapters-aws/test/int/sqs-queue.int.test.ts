import { GetQueueUrlCommand, ReceiveMessageCommand, SendMessageCommand } from '@aws-sdk/client-sqs';
import type { DocumentJob } from '@spur/domain';
import type { QueueName } from '@spur/ports';
import { describeJobQueue, eventually, makeJob, sleep } from '@spur/ports/contract';
import { afterAll, describe, expect, it } from 'vitest';
import {
  bootstrapQueues,
  createLocalSqsClient,
  localQueueUrls,
  parseLocalStackEnv,
  queueNameOf,
  SqsJobConsumer,
  SqsJobQueue,
} from '../../src/index.ts';
import { stackEnv } from './stack-env.ts';

// WP-313 AC2 against ElasticMQ pinned in docker/compose.yaml. Time is the server's, so the
// suite's clock advances are real waits (one of them 61 s).

/**
 * The suite advances one second past the visibility timeout between redeliveries. With real time
 * the queues must use that whole step, or a job would be redelivered more than once per step.
 */
const STEP_SECONDS = 3;
const client = createLocalSqsClient(parseLocalStackEnv(stackEnv()));
afterAll(() => client.destroy());

async function newQueues() {
  const queueUrls = localQueueUrls(parseLocalStackEnv(stackEnv()));
  const options = { visibilityTimeoutSeconds: STEP_SECONDS };
  expect(await bootstrapQueues(client, queueUrls, options)).toHaveLength(6);
  expect(await bootstrapQueues(client, queueUrls, options)).toEqual([]);
  return {
    queueUrls,
    queue: new SqsJobQueue({ client, queueUrls }),
    consumer: new SqsJobConsumer({ client, queueUrls, waitTimeSeconds: 5 }),
  };
}

describeJobQueue('SQS adapters against ElasticMQ', async () => {
  const { queueUrls, queue, consumer } = await newQueues();
  const dead = new Map<string, string>();
  return {
    queue,
    consumer,
    visibilityTimeoutSeconds: STEP_SECONDS - 1,
    advanceSeconds: (seconds) => sleep(seconds * 1000),
    // Received messages stay hidden for a while, so collect them by id across calls.
    deadLetters: async (name: QueueName) => {
      const dlq = await client.send(
        new GetQueueUrlCommand({ QueueName: `${queueNameOf(queueUrls[name] ?? '')}-dlq` }),
      );
      const out = await client.send(
        new ReceiveMessageCommand({ QueueUrl: dlq.QueueUrl, MaxNumberOfMessages: 10 }),
      );
      for (const m of out.Messages ?? []) dead.set(m.MessageId ?? '', m.Body ?? '');
      return [...dead.values()];
    },
    sendRaw: async (name, body) => {
      await client.send(new SendMessageCommand({ QueueUrl: queueUrls[name], MessageBody: body }));
    },
  };
});

describe('SQS adapters against ElasticMQ (WP-313)', () => {
  it('REQ-ENG-009 AC2 sends 23 jobs in batches and receives each once', async () => {
    const { queue, consumer } = await newQueues();
    const sizes: number[] = [];
    const ids = new Set<string>();
    const idle = async () => [];
    const stop = await consumer.start({
      ingest: idle,
      flush: idle,
      deliver: idle,
      large: idle,
      webhook: idle,
      process: async (batch) => {
        sizes.push(batch.length);
        for (const { job } of batch) ids.add((job as DocumentJob).artifactId);
        return [];
      },
    });
    await queue.send(
      'process',
      Array.from({ length: 23 }, (_, i) => makeJob(i + 1)),
    );
    await eventually(() => expect(ids.size).toBe(23), 10_000);
    await stop();
    expect(Math.max(...sizes)).toBeLessThanOrEqual(10);
    expect(sizes.reduce((a, b) => a + b, 0)).toBe(23);
  });

  it('section 4 stop waits for the in-flight batch and does not wait out the long poll', async () => {
    const { queue, consumer } = await newQueues();
    let release = () => {};
    let started = false;
    let finished = false;
    const idle = async () => [];
    const stop = await consumer.start({
      process: idle,
      flush: idle,
      deliver: idle,
      large: idle,
      webhook: idle,
      ingest: async () => {
        started = true;
        await new Promise<void>((resolve) => {
          release = resolve;
        });
        finished = true;
        return [];
      },
    });
    await queue.send('ingest', [makeJob(1)]);
    await eventually(() => expect(started).toBe(true));
    let stopped = false;
    const stopping = stop().then(() => {
      stopped = true;
    });
    await sleep(200);
    expect(stopped).toBe(false);
    const before = performance.now();
    release();
    await stopping;
    expect(finished).toBe(true);
    expect(performance.now() - before).toBeLessThan(2_000);
  });
});
