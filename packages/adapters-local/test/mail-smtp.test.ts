import { createServer } from 'node:net';
import { describe, expect, it } from 'vitest';
import type { Logger } from '../src/logger.ts';
import { SmtpMailer, smtpMailerFromEnv } from '../src/mail-smtp.ts';

// WP-804 (Q-1014 point 4): the SMTP mailer's settings and failures. Sending to Mailpit is proved
// by apps/api/test/invitations.int.test.ts.

const closedPort = (): Promise<number> =>
  new Promise((resolve) => {
    const server = createServer();
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      server.close(() => resolve(typeof address === 'object' && address ? address.port : 0));
    });
  });

describe('WP-804 SmtpMailer', () => {
  it('WP-804 Q-1014 without SPUR_SMTP_HOST there is no SMTP mailer; bad settings are refused', () => {
    expect(smtpMailerFromEnv({})).toBeNull();
    expect(smtpMailerFromEnv({ SPUR_SMTP_HOST: 'localhost' })).toBeInstanceOf(SmtpMailer);
    expect(() => smtpMailerFromEnv({ SPUR_SMTP_HOST: 'localhost', SPUR_SMTP_PORT: '0' })).toThrow(
      'Invalid SMTP mailer environment',
    );
    expect(() => new SmtpMailer({ host: 'localhost', port: 25, sender: 'nobody' })).toThrow(
      'Invalid SMTP mailer options',
    );
  });

  it('WP-804 REQ-CON-008 a refused connection is INTERNAL and logs counts, never the address', async () => {
    const lines: unknown[] = [];
    const logger: Logger = {
      info: (...l) => lines.push(l),
      warn: (...l) => lines.push(l),
      error: (...l) => lines.push(l),
    };
    const mailer = new SmtpMailer({
      host: '127.0.0.1',
      port: await closedPort(),
      sender: 'spur@spur.local',
      logger,
    });
    await expect(
      mailer.send({ to: ['someone@x.test'], subject: 'Hello', text: 'Body' }),
    ).rejects.toMatchObject({ code: 'INTERNAL', details: { recipients: 1 } });
    expect(lines).toEqual([['mail.failed', expect.objectContaining({ recipients: 1 })]]);
    expect(JSON.stringify(lines)).not.toContain('someone@x.test');
  });
});
