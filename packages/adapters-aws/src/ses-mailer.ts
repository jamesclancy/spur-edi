import { type SESv2Client, SendEmailCommand } from '@aws-sdk/client-sesv2';
import { errorSummary, type Logger, parseMailMessage, silentLogger } from '@spur/adapters-local';
import { SpurError } from '@spur/domain';
import type { Mailer, MailMessage } from '@spur/ports';
import MailComposer from 'nodemailer/lib/mail-composer';
import { z } from 'zod';
import { classifyAwsError } from './aws-errors.ts';

const optionsSchema = z.object({
  /** Verified SES identity used when a message has no `from` (section 4 Mailer row). */
  sender: z.email(),
  /** Optional SES configuration set, for event publishing. */
  configurationSetName: z.string().min(1).optional(),
});

export interface SesMailerOptions extends z.infer<typeof optionsSchema> {
  client: SESv2Client;
  logger?: Logger;
}

/**
 * The raw MIME message for `msg` (ADR-011: nodemailer's MIME builder). Bcc recipients are left out
 * of the headers; the caller gives them to SES as destinations. Nothing is read from files or URLs.
 */
export async function buildRawMessage(msg: MailMessage, sender: string): Promise<Buffer> {
  const composer = new MailComposer({
    from: msg.from ?? sender,
    to: msg.to,
    ...(msg.cc === undefined ? {} : { cc: msg.cc }),
    ...(msg.replyTo === undefined ? {} : { replyTo: msg.replyTo }),
    subject: msg.subject,
    text: msg.text,
    ...(msg.html === undefined ? {} : { html: msg.html }),
    ...(msg.headers === undefined ? {} : { headers: msg.headers }),
    attachments: (msg.attachments ?? []).map((a) => ({
      filename: a.filename,
      contentType: a.contentType,
      content: Buffer.from(a.content),
    })),
    disableFileAccess: true,
    disableUrlAccess: true,
  });
  return composer.compile().build();
}

/** Mailer on Amazon SES (API v2), sending each message as one raw MIME message. */
export class SesMailer implements Mailer {
  readonly #client: SESv2Client;
  readonly #options: z.infer<typeof optionsSchema>;
  readonly #logger: Logger;

  constructor(options: SesMailerOptions) {
    const parsed = optionsSchema.safeParse(options);
    if (!parsed.success) {
      throw new SpurError('CONFIG_INVALID', 'Invalid SES mailer options', {
        details: { paths: parsed.error.issues.map((i) => i.path.join('.')) },
      });
    }
    this.#client = options.client;
    this.#options = parsed.data;
    this.#logger = options.logger ?? silentLogger;
  }

  async send(msg: MailMessage): Promise<void> {
    // Refuses no recipients, a bad address or an empty subject with CONFIG_INVALID (REQ-CON-003).
    const parsed = parseMailMessage(msg);
    const from = parsed.from ?? this.#options.sender;
    const Data = await buildRawMessage(parsed, this.#options.sender);
    const recipients = parsed.to.length + (parsed.cc?.length ?? 0) + (parsed.bcc?.length ?? 0);
    try {
      await this.#client.send(
        new SendEmailCommand({
          FromEmailAddress: from,
          Destination: {
            ToAddresses: parsed.to,
            ...(parsed.cc === undefined ? {} : { CcAddresses: parsed.cc }),
            ...(parsed.bcc === undefined ? {} : { BccAddresses: parsed.bcc }),
          },
          Content: { Raw: { Data } },
          ...(this.#options.configurationSetName === undefined
            ? {}
            : { ConfigurationSetName: this.#options.configurationSetName }),
        }),
      );
    } catch (error) {
      const mapped = classifyAwsError('SES', 'send', error, { recipients });
      this.#logger.error('mail.failed', { recipients, error: errorSummary(mapped) });
      throw mapped;
    }
    // Counts and sizes only: addresses and subjects can be personal data.
    this.#logger.info('mail.sent', {
      recipients,
      attachments: parsed.attachments?.length ?? 0,
      bytes: Data.length,
    });
  }
}
