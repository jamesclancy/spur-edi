import type { SESv2Client, SendEmailCommand } from '@aws-sdk/client-sesv2';
import type { Logger } from '@spur/adapters-local';
import type { MailMessage } from '@spur/ports';
import { expectSpurError } from '@spur/ports/contract';
import { simpleParser } from 'mailparser';
import { describe, expect, it } from 'vitest';
import { SesMailer } from '../src/index.ts';

// The raw MIME message and request shape with a hand-written client fake (Q-697); the Mailer
// contract suite runs against moto in test/int/moto-contracts.int.test.ts.

const MESSAGE: MailMessage = {
  to: ['ops@example.com'],
  cc: ['lead@example.com'],
  bcc: ['audit@example.com'],
  replyTo: 'support@example.com',
  subject: 'ACK_OVERDUE für Interchange 000000123',
  text: 'No acknowledgement arrived within the SLA.',
  html: '<p>No acknowledgement arrived within the SLA.</p>',
  headers: { 'X-Spur-Alert': 'ack-overdue' },
  attachments: [
    {
      filename: 'interchange.edi',
      contentType: 'application/edifact',
      content: new TextEncoder().encode("UNB+UNOC:3+A+B+261225:1200+1'"),
    },
  ],
};

function mailerWith(respond: (command: unknown) => unknown = () => ({ MessageId: 'm1' })) {
  const sent: SendEmailCommand[] = [];
  const lines: string[] = [];
  const log = (message: string, data?: Record<string, unknown>) =>
    lines.push(JSON.stringify({ message, ...data }));
  const logger: Logger = { info: log, warn: log, error: log };
  const client = {
    send: async (command: SendEmailCommand) => {
      sent.push(command);
      const result = respond(command);
      if (result instanceof Error) throw result;
      return result;
    },
  } as unknown as SESv2Client;
  return { mailer: new SesMailer({ client, sender: 'spur@example.com', logger }), sent, lines };
}

describe('SesMailer (WP-604)', () => {
  it('REQ-ARC-003 AC5 sends one raw MIME message with the attachment to every recipient', async () => {
    const { mailer, sent, lines } = mailerWith();
    await mailer.send(MESSAGE);
    expect(sent).toHaveLength(1);
    const input = (sent[0] as SendEmailCommand).input;
    expect(input.FromEmailAddress).toBe('spur@example.com');
    expect(input.Destination).toEqual({
      ToAddresses: ['ops@example.com'],
      CcAddresses: ['lead@example.com'],
      BccAddresses: ['audit@example.com'],
    });
    const raw = Buffer.from(input.Content?.Raw?.Data ?? new Uint8Array());
    expect(raw.toString('latin1')).not.toMatch(/^bcc:/im);
    const parsed = await simpleParser(raw);
    expect(parsed.from?.text).toBe('spur@example.com');
    expect(parsed.subject).toBe(MESSAGE.subject);
    expect(parsed.text?.trim()).toBe(MESSAGE.text);
    expect(parsed.html).toContain('No acknowledgement');
    expect(parsed.replyTo?.text).toBe('support@example.com');
    expect(parsed.headers.get('x-spur-alert')).toBe('ack-overdue');
    expect(parsed.attachments).toHaveLength(1);
    expect(parsed.attachments[0]).toMatchObject({
      filename: 'interchange.edi',
      contentType: 'application/edifact',
    });
    expect(new Uint8Array(parsed.attachments[0]?.content ?? [])).toEqual(
      MESSAGE.attachments?.[0]?.content,
    );
    // Counts only: no address or subject in the log.
    expect(lines.join('\n')).not.toMatch(/example\.com|ACK_OVERDUE/);
  });

  it('REQ-ARC-003 a message with its own sender is sent from it', async () => {
    const { mailer, sent } = mailerWith();
    await mailer.send({
      to: ['ops@example.com'],
      from: 'alerts@example.com',
      subject: 's',
      text: 't',
    });
    expect((sent[0] as SendEmailCommand).input.FromEmailAddress).toBe('alerts@example.com');
  });

  it('REQ-CON-003 AC5 an empty recipient list is CONFIG_INVALID and sends nothing', async () => {
    const { mailer, sent } = mailerWith();
    await expectSpurError(mailer.send({ ...MESSAGE, to: [] }), 'CONFIG_INVALID');
    await expectSpurError(mailer.send({ ...MESSAGE, to: ['not an address'] }), 'CONFIG_INVALID');
    expect(sent).toEqual([]);
  });

  it('REQ-CON-004 SES failures are classified as in Q-019', async () => {
    const awsError = (name: string, status: number) =>
      Object.assign(new Error('echoes the request'), {
        name,
        $metadata: { httpStatusCode: status },
      });
    const cases: [Error, string][] = [
      [awsError('MessageRejected', 400), 'CONFIG_INVALID'],
      [awsError('TooManyRequestsException', 429), 'INTERNAL'],
      [awsError('AccessDeniedException', 403), 'INTERNAL'],
    ];
    for (const [failure, code] of cases) {
      const { mailer } = mailerWith(() => failure);
      await expectSpurError(mailer.send(MESSAGE), code);
    }
    expect(() => new SesMailer({ client: {} as SESv2Client, sender: 'nope' })).toThrow(
      expect.objectContaining({ code: 'CONFIG_INVALID' }),
    );
  });
});
