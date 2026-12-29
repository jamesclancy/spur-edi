import {
  ChangeMessageVisibilityCommand,
  DeleteMessageBatchCommand,
  ReceiveMessageCommand,
  type SendMessageBatchCommand,
  type SQSClient,
} from '@aws-sdk/client-sqs';
import type { Logger } from '@spur/adapters-local';
import type { JobHandler, QueueName } from '@spur/ports';
import { eventually, makeJob } from '@spur/ports/contract';
import { describe, expect, it } from 'vitest';
import { SqsJobConsumer, SqsJobQueue } from '../src/index.ts';

// Request shape and error handling with a mocked client; the behaviour against ElasticMQ is in
// test/int/sqs-queue.int.test.ts.

const queueUrls = {
  ingest: 'http://q/ingest',
  process: 'http://q/process',
  flush: 'http://q/flush',
  deliver: 'http://q/deliver',
};
const awsError = (name: string) =>
  Object.assign(new Error('echo'), { name, $metadata: { httpStatusCode: 400 } });

function fakeClient(respond: (command: unknown) => unknown) {
  const sent: unknown[] = [];
  const client = {
    send: async (command: unknown, options?: { abortSignal?: AbortSignal }) => {
      sent.push(command);
      const result = respond(command);
      if (result instanceof Error) throw result;
      if (result !== undefined) return result;
      // Nothing to receive: hold the long poll until it is aborted.
      return new Promise((_, reject) => {
        options?.abortSignal?.addEventListener('abort', () => reject(awsError('AbortError')));
      });
    },
  } as unknown as SQSClient;
  return { client, sent };
}

describe('SqsJobQueue', () => {
  it('REQ-ENG-009 AC2 splits a send into SendMessageBatch calls of at most 10', async () => {
    const { client, sent } = fakeClient(() => ({}));
    const jobs = Array.from({ length: 23 }, (_, i) => makeJob(i));
    await new SqsJobQueue({ client, queueUrls }).send('process', jobs, { delaySeconds: 900 });
    const inputs = sent.map((c) => (c as SendMessageBatchCommand).input);
    expect(inputs.map((i) => i.Entries?.length)).toEqual([10, 10, 3]);
    expect(inputs.every((i) => i.QueueUrl === queueUrls.process)).toBe(true);
    expect(inputs.flatMap((i) => i.Entries ?? []).every((e) => e.DelaySeconds === 900)).toBe(true);
    expect(
      inputs.flatMap((i) => i.Entries ?? []).map((e) => JSON.parse(e.MessageBody ?? '')),
    ).toEqual(jobs);
  });

  it('REQ-ENG-009 a partly rejected batch, a missing queue and an SDK failure reject', async () => {
    const send = (respond: () => unknown) =>
      new SqsJobQueue({ client: fakeClient(respond).client, queueUrls }).send('flush', [
        makeJob(1),
      ]);
    await expect(send(() => ({ Failed: [{ Id: '0', Code: 'Throttled' }] }))).rejects.toMatchObject({
      code: 'INTERNAL',
      details: { queue: 'flush', codes: ['Throttled'] },
    });
    await expect(send(() => awsError('QueueDoesNotExist'))).rejects.toMatchObject({
      code: 'CONFIG_INVALID',
    });
    await expect(send(() => awsError('InternalFailure'))).rejects.toMatchObject({
      code: 'INTERNAL',
      message: 'SQS send failed: InternalFailure',
    });
  });
});

describe('the large queue (CR-044)', () => {
  it('CR-044 Q-800 sends to large when its URL is set', async () => {
    const { client, sent } = fakeClient(() => ({}));
    const urls = { ...queueUrls, large: 'http://q/large' };
    await new SqsJobQueue({ client, queueUrls: urls }).send('large', [makeJob(1)]);
    expect((sent[0] as SendMessageBatchCommand).input.QueueUrl).toBe('http://q/large');
  });

  it('CR-044 Q-800 without a URL a send to large fails with CONFIG_INVALID and sends nothing', async () => {
    const { client, sent } = fakeClient(() => ({}));
    await expect(
      new SqsJobQueue({ client, queueUrls }).send('large', [makeJob(1)]),
    ).rejects.toMatchObject({ code: 'CONFIG_INVALID', details: { queue: 'large' } });
    expect(sent).toEqual([]);
  });

  it('CR-044 CR-092 Q-800 the consumer polls large and webhook only when their URLs are set', async () => {
    const polled = new Set<unknown>();
    const { client } = fakeClient((command) => {
      if (command instanceof ReceiveMessageCommand) polled.add(command.input.QueueUrl);
      return undefined;
    });
    const idle: JobHandler = async () => [];
    const handlers = {
      ingest: idle,
      process: idle,
      flush: idle,
      deliver: idle,
      large: idle,
      webhook: idle,
    };
    const both = { ...queueUrls, large: 'http://q/large', webhook: 'http://q/webhook' };
    for (const urls of [queueUrls, { ...queueUrls, large: 'http://q/large' }, both]) {
      polled.clear();
      const stop = await new SqsJobConsumer({ client, queueUrls: urls }).start(handlers);
      await eventually(() => expect(polled.size).toBe(Object.keys(urls).length));
      await stop();
      expect([...polled].sort()).toEqual(Object.values(urls).sort());
    }
  });
});

/** Runs the consumer over one scripted receive on the ingest queue. */
async function consume(
  first: unknown,
  handler: JobHandler,
  other: (command: unknown) => unknown = () => ({}),
) {
  let polls = 0;
  const { client, sent } = fakeClient((command) => {
    if (!(command instanceof ReceiveMessageCommand)) return other(command);
    if (command.input.QueueUrl !== queueUrls.ingest) return undefined;
    polls++;
    return polls === 1 ? first : undefined;
  });
  const logs: string[] = [];
  const log = (message: string) => void logs.push(message);
  const logger: Logger = { info: log, warn: log, error: log };
  const idle: JobHandler = async () => [];
  const handlers: Record<QueueName, JobHandler> = {
    ingest: handler,
    process: idle,
    flush: idle,
    deliver: idle,
    large: idle,
    webhook: idle,
  };
  const consumer = new SqsJobConsumer({ client, queueUrls, errorBackoffMs: 1, logger });
  const stop = await consumer.start(handlers);
  await eventually(() => expect(polls).toBe(2));
  await stop();
  return { sent, logs };
}

const message = (id: string, body: string, count = '1') => ({
  MessageId: id,
  ReceiptHandle: `r-${id}`,
  Body: body,
  Attributes: { ApproximateReceiveCount: count },
});

describe('SqsJobConsumer', () => {
  it('REQ-ENG-009 AC2 deletes succeeded messages only and passes receiveCount', async () => {
    const seen: unknown[] = [];
    const { sent } = await consume(
      {
        Messages: [
          message('a', JSON.stringify(makeJob(1))),
          message('b', JSON.stringify(makeJob(2)), '3'),
        ],
      },
      async (batch) => {
        seen.push(...batch);
        return ['b'];
      },
    );
    expect(seen).toEqual([
      { messageId: 'a', receiveCount: 1, job: makeJob(1) },
      { messageId: 'b', receiveCount: 3, job: makeJob(2) },
    ]);
    const receive = sent.find((c) => c instanceof ReceiveMessageCommand) as ReceiveMessageCommand;
    expect(receive.input).toMatchObject({ MaxNumberOfMessages: 10, WaitTimeSeconds: 20 });
    const deletes = sent.filter((c) => c instanceof DeleteMessageBatchCommand);
    expect(deletes.map((d) => d.input.Entries)).toEqual([[{ Id: '0', ReceiptHandle: 'r-a' }]]);
  });

  it('REQ-ENG-002 a handler that throws deletes nothing', async () => {
    const { sent, logs } = await consume(
      { Messages: [message('a', JSON.stringify(makeJob(1)))] },
      async () => {
        throw new Error('boom');
      },
    );
    expect(sent.some((c) => c instanceof DeleteMessageBatchCommand)).toBe(false);
    expect(logs).toEqual(['queue.handler_failed']);
  });

  it('REQ-ENG-002 a malformed message is released at once and never reaches the handler', async () => {
    let calls = 0;
    const handler: JobHandler = async () => {
      calls++;
      return [];
    };
    const messages = { Messages: [message('a', 'not json'), message('b', '{}')] };
    const { sent, logs } = await consume(messages, handler);
    expect(calls).toBe(0);
    const released = sent.filter((c) => c instanceof ChangeMessageVisibilityCommand);
    expect(released.map((c) => c.input.VisibilityTimeout)).toEqual([0, 0]);
    expect(logs).toEqual(['queue.malformed_message', 'queue.malformed_message']);
    const failing = await consume(messages, handler, () => awsError('InternalFailure'));
    expect(failing.logs).toContain('queue.release_failed');
  });

  it('REQ-ENG-009 receive and delete failures are logged and consuming goes on', async () => {
    const ok: JobHandler = async () => [];
    expect((await consume(awsError('InternalFailure'), ok)).logs).toEqual(['queue.receive_failed']);
    const one = { Messages: [message('a', JSON.stringify(makeJob(1)))] };
    expect((await consume(one, ok, () => awsError('InternalFailure'))).logs).toEqual([
      'queue.delete_failed',
    ]);
    expect((await consume(one, ok, () => ({ Failed: [{ Id: '0' }] }))).logs).toEqual([
      'queue.delete_failed',
    ]);
  });
});
