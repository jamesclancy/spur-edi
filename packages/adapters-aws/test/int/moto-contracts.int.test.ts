import { randomUUID } from 'node:crypto';
import { CreateScheduleGroupCommand, SchedulerClient } from '@aws-sdk/client-scheduler';
import { GetSecretValueCommand, SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import { CreateEmailIdentityCommand, SESv2Client } from '@aws-sdk/client-sesv2';
import {
  GetQueueUrlCommand,
  ReceiveMessageCommand,
  SendMessageCommand,
  SQSClient,
} from '@aws-sdk/client-sqs';
import type { Logger } from '@spur/adapters-local';
import type { MailMessage, QueueName } from '@spur/ports';
import {
  describeJobQueue,
  describeMailer,
  describeScheduleStore,
  describeSecretStore,
  sleep,
} from '@spur/ports/contract';
import { type AddressObject, simpleParser } from 'mailparser';
import { afterAll, describe, expect, inject, it } from 'vitest';
import {
  bootstrapQueues,
  EventBridgeScheduleStore,
  QUEUE_NAMES,
  type QueueUrls,
  queueNameOf,
  SecretsManagerSecretStore,
  SesMailer,
  SqsJobConsumer,
  SqsJobQueue,
} from '../../src/index.ts';
import { listSchedules } from '../schedule-harness.ts';

// WP-604 AC1, AC3 and AC5: the shared port contract suites against the moto server (Q-697).
// Each harness gets its own secret prefix, schedule group or sender, so tests never share state.

const endpoint = inject('motoEndpoint');
// Placeholders for a throwaway emulator, not secrets.
const config = {
  endpoint,
  region: 'eu-west-1',
  credentials: { accessKeyId: 'testing', secretAccessKey: 'testing' },
};
const ACCOUNT = '123456789012';
const secrets = new SecretsManagerClient(config);
const scheduler = new SchedulerClient(config);
const ses = new SESv2Client(config);
const sqs = new SQSClient({ ...config, useQueueUrlAsEndpoint: false });
afterAll(() => {
  for (const client of [secrets, scheduler, ses, sqs]) client.destroy();
});

function spyLogger(): { logger: Logger; lines: string[] } {
  const lines: string[] = [];
  const log = (level: string) => (message: string, data?: Record<string, unknown>) =>
    lines.push(JSON.stringify({ level, message, ...data }));
  return { logger: { info: log('info'), warn: log('warn'), error: log('error') }, lines };
}

describeSecretStore('SecretsManagerSecretStore against moto', async () => {
  const { logger, lines } = spyLogger();
  const store = new SecretsManagerSecretStore({
    client: secrets,
    prefix: `spur/test-${randomUUID()}/channels/`,
    kmsKeyId: 'alias/spur-test',
    logger,
  });
  return { store, logLines: () => lines };
});

describe('WP-713 AC9 Q-806 alert webhook refs against moto', () => {
  it('WP-713 AC9 an alert/ ref is stored and read under the alert prefix, not the channel prefix', async () => {
    const run = `spur/test-${randomUUID()}`;
    const store = new SecretsManagerSecretStore({
      client: secrets,
      prefix: `${run}/channels/`,
      alertPrefix: `${run}/alerts/`,
      kmsKeyId: 'alias/spur-test',
    });
    const value = { url: 'https://hooks.example.com/services/T0/B0/x' };
    await store.put('alert/tenant-a/rule-1', value);
    expect(await store.get('alert/tenant-a/rule-1')).toEqual(value);
    const raw = await secrets.send(
      new GetSecretValueCommand({ SecretId: `${run}/alerts/tenant-a/rule-1` }),
    );
    expect(JSON.parse(raw.SecretString ?? '')).toEqual(value);
  });
});

// WP-709 AC8: every queue, `large` included (CR-044), with the URLs a deployment would set.
describeJobQueue('SQS adapters against moto', async () => {
  const prefix = `spur-${randomUUID().slice(0, 8)}`;
  const queueUrls = Object.fromEntries(
    QUEUE_NAMES.map((q) => [q, `https://sqs.eu-west-1.amazonaws.com/${ACCOUNT}/${prefix}-${q}`]),
  ) as unknown as QueueUrls;
  // The suite steps one second past the visibility timeout between redeliveries.
  await bootstrapQueues(sqs, queueUrls, { visibilityTimeoutSeconds: 3 });
  const dead = new Map<string, string>();
  return {
    queue: new SqsJobQueue({ client: sqs, queueUrls }),
    consumer: new SqsJobConsumer({ client: sqs, queueUrls, waitTimeSeconds: 1 }),
    visibilityTimeoutSeconds: 2,
    advanceSeconds: (seconds) => sleep(seconds * 1000),
    deadLetters: async (name: QueueName) => {
      const dlq = await sqs.send(
        new GetQueueUrlCommand({ QueueName: `${queueNameOf(queueUrls[name] ?? '')}-dlq` }),
      );
      const out = await sqs.send(
        new ReceiveMessageCommand({ QueueUrl: dlq.QueueUrl, MaxNumberOfMessages: 10 }),
      );
      for (const m of out.Messages ?? []) dead.set(m.MessageId ?? '', m.Body ?? '');
      return [...dead.values()];
    },
    sendRaw: async (name, body) => {
      await sqs.send(new SendMessageCommand({ QueueUrl: queueUrls[name], MessageBody: body }));
    },
  };
});

describeScheduleStore('EventBridgeScheduleStore against moto', async () => {
  const groupName = `spur-${randomUUID().slice(0, 8)}`;
  await scheduler.send(new CreateScheduleGroupCommand({ Name: groupName }));
  const store = new EventBridgeScheduleStore({
    client: scheduler,
    groupName,
    ingestQueueArn: `arn:aws:sqs:eu-west-1:${ACCOUNT}:spur-test-ingest`,
    roleArn: `arn:aws:iam::${ACCOUNT}:role/spur-test-scheduler`,
  });
  return { store, list: () => listSchedules(scheduler, groupName) };
});

const addresses = (field: AddressObject | AddressObject[] | undefined): string[] =>
  (Array.isArray(field) ? field : field === undefined ? [] : [field]).flatMap((a) =>
    a.value.map((v) => v.address ?? ''),
  );

/** The raw messages moto accepted from `sender`, decoded back into port messages. */
async function sentBy(sender: string): Promise<MailMessage[]> {
  const data = (await (await fetch(`${endpoint}/moto-api/data.json`)).json()) as {
    ses?: { RawMessage?: { source: string; raw_data: string }[] };
  };
  const raw = (data.ses?.RawMessage ?? []).filter((m) => m.source === sender);
  const messages: MailMessage[] = [];
  for (const { raw_data } of raw) {
    const parsed = await simpleParser(raw_data);
    const cc = addresses(parsed.cc);
    messages.push({
      ...(addresses(parsed.from)[0] === sender ? {} : { from: addresses(parsed.from)[0] ?? '' }),
      to: addresses(parsed.to),
      ...(cc.length === 0 ? {} : { cc }),
      subject: parsed.subject ?? '',
      text: (parsed.text ?? '').replace(/\n$/, ''),
      ...(parsed.attachments.length === 0
        ? {}
        : {
            attachments: parsed.attachments.map((a) => ({
              filename: a.filename ?? '',
              contentType: a.contentType,
              content: new Uint8Array(a.content),
            })),
          }),
    });
  }
  return messages;
}

async function newMailer(): Promise<{ mailer: SesMailer; sender: string }> {
  const sender = `spur-${randomUUID()}@example.com`;
  await ses.send(new CreateEmailIdentityCommand({ EmailIdentity: sender }));
  return { mailer: new SesMailer({ client: ses, sender }), sender };
}

describeMailer('SesMailer against moto', async () => {
  const { mailer, sender } = await newMailer();
  return { mailer, sent: () => sentBy(sender) };
});

describe('SesMailer against moto (WP-604)', () => {
  it('REQ-ARC-003 AC5 a message with an attachment arrives with the attachment intact', async () => {
    const { mailer, sender } = await newMailer();
    const message: MailMessage = {
      to: ['ops@example.com'],
      cc: ['lead@example.com'],
      subject: 'Daily interchange report',
      text: 'The report is attached.',
      attachments: [
        {
          filename: 'report.csv',
          contentType: 'text/csv',
          content: new TextEncoder().encode('interchange,status\n000000123,ACK_OVERDUE\n'),
        },
      ],
    };
    await mailer.send(message);
    expect(await sentBy(sender)).toEqual([message]);
  });

  it('REQ-CON-004 an unverified sender is refused as CONFIG_INVALID', async () => {
    const mailer = new SesMailer({ client: ses, sender: `nobody-${randomUUID()}@example.com` });
    await expect(
      mailer.send({ to: ['ops@example.com'], subject: 's', text: 't' }),
    ).rejects.toMatchObject({ code: 'CONFIG_INVALID' });
  });
});
