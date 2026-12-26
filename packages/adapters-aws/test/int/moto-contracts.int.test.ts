import { randomUUID } from 'node:crypto';
import { CreateScheduleGroupCommand, SchedulerClient } from '@aws-sdk/client-scheduler';
import { SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import { CreateEmailIdentityCommand, SESv2Client } from '@aws-sdk/client-sesv2';
import type { Logger } from '@spur/adapters-local';
import type { MailMessage } from '@spur/ports';
import { describeMailer, describeScheduleStore, describeSecretStore } from '@spur/ports/contract';
import { type AddressObject, simpleParser } from 'mailparser';
import { afterAll, describe, expect, inject, it } from 'vitest';
import { EventBridgeScheduleStore, SecretsManagerSecretStore, SesMailer } from '../../src/index.ts';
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
afterAll(() => {
  for (const client of [secrets, scheduler, ses]) client.destroy();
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
