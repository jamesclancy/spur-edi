import { readFileSync } from 'node:fs';
import { SpurError } from '@spur/domain';
import type { Mailer, MailMessage } from '@spur/ports';
import nodemailer from 'nodemailer';
import { z } from 'zod';
import { errorSummary, type Logger, silentLogger } from './logger.ts';
import { parseMailMessage } from './mail-memory.ts';

// A Mailer over an SMTP relay for local runs (WP-804, Q-1014 point 4), such as the compose
// stack's Mailpit. It always upgrades with STARTTLS and verifies the server certificate, so
// nothing is sent in clear text (REQ-SEC-004). Deployed runtimes use SES (adapters-aws).

const optionsSchema = z.object({
  host: z.string().min(1),
  port: z.number().int().min(1).max(65_535),
  /** Used when a message has no `from` (section 4 Mailer row). */
  sender: z.email(),
  /** PEM CA certificates to trust besides the system ones, such as docker/mail-tls's. */
  ca: z.string().min(1).optional(),
});

export interface SmtpMailerOptions extends z.infer<typeof optionsSchema> {
  logger?: Logger;
}

/** Environment of `smtpMailerFromEnv`; without `SPUR_SMTP_HOST` there is no SMTP mailer. */
export const smtpMailerEnvSchema = z.object({
  SPUR_SMTP_HOST: z.string().min(1).optional(),
  SPUR_SMTP_PORT: z.coerce.number().int().min(1).max(65_535).default(587),
  SPUR_SMTP_SENDER: z.email().default('spur@spur.local'),
  SPUR_SMTP_CA_FILE: z.string().min(1).optional(),
});

const invalid = (what: string, error: z.ZodError) =>
  new SpurError('CONFIG_INVALID', `Invalid ${what}`, {
    details: { paths: error.issues.map((i) => i.path.join('.')) },
  });

/** Mailer on an SMTP relay, one message per `send`. */
export class SmtpMailer implements Mailer {
  readonly #transport: ReturnType<typeof nodemailer.createTransport>;
  readonly #sender: string;
  readonly #logger: Logger;

  constructor(options: SmtpMailerOptions) {
    const parsed = optionsSchema.safeParse(options);
    if (!parsed.success) throw invalid('SMTP mailer options', parsed.error);
    const { host, port, sender, ca } = parsed.data;
    this.#sender = sender;
    this.#logger = options.logger ?? silentLogger;
    this.#transport = nodemailer.createTransport({
      host,
      port,
      secure: false,
      requireTLS: true,
      tls: {
        servername: /^[\d.]+$|:/.test(host) ? undefined : host,
        rejectUnauthorized: true,
        minVersion: 'TLSv1.2',
        ...(ca === undefined ? {} : { ca }),
      },
      connectionTimeout: 10_000,
      greetingTimeout: 10_000,
      socketTimeout: 30_000,
      disableFileAccess: true,
      disableUrlAccess: true,
      logger: false,
      debug: false,
    });
  }

  async send(msg: MailMessage): Promise<void> {
    const parsed = parseMailMessage(msg);
    const recipients = parsed.to.length + (parsed.cc?.length ?? 0) + (parsed.bcc?.length ?? 0);
    try {
      await this.#transport.sendMail({
        from: parsed.from ?? this.#sender,
        to: parsed.to,
        ...(parsed.cc === undefined ? {} : { cc: parsed.cc }),
        ...(parsed.bcc === undefined ? {} : { bcc: parsed.bcc }),
        ...(parsed.replyTo === undefined ? {} : { replyTo: parsed.replyTo }),
        subject: parsed.subject,
        text: parsed.text,
        ...(parsed.html === undefined ? {} : { html: parsed.html }),
        ...(parsed.headers === undefined ? {} : { headers: parsed.headers }),
        attachments: (parsed.attachments ?? []).map((a) => ({
          filename: a.filename,
          contentType: a.contentType,
          content: Buffer.from(a.content),
        })),
      });
    } catch (error) {
      // The reply text can quote addresses, so only the error's name and code are kept.
      const summary = errorSummary(error);
      this.#logger.error('mail.failed', { recipients, error: summary });
      throw new SpurError('INTERNAL', `SMTP send failed: ${summary.code ?? summary.name}`, {
        details: { recipients },
      });
    }
    // Counts only: addresses and subjects can be personal data.
    this.#logger.info('mail.sent', { recipients, attachments: parsed.attachments?.length ?? 0 });
  }
}

/**
 * The SMTP mailer the environment asks for, or null when `SPUR_SMTP_HOST` is not set. The
 * local API uses it when present (WP-804); tests and the memory runtime keep MemoryMailer.
 */
export function smtpMailerFromEnv(
  env: Record<string, string | undefined>,
  logger?: Logger,
): SmtpMailer | null {
  const parsed = smtpMailerEnvSchema.safeParse(env);
  if (!parsed.success) throw invalid('SMTP mailer environment', parsed.error);
  const { SPUR_SMTP_HOST, SPUR_SMTP_PORT, SPUR_SMTP_SENDER, SPUR_SMTP_CA_FILE } = parsed.data;
  if (SPUR_SMTP_HOST === undefined) return null;
  return new SmtpMailer({
    host: SPUR_SMTP_HOST,
    port: SPUR_SMTP_PORT,
    sender: SPUR_SMTP_SENDER,
    ...(SPUR_SMTP_CA_FILE === undefined ? {} : { ca: readFileSync(SPUR_SMTP_CA_FILE, 'utf8') }),
    ...(logger === undefined ? {} : { logger }),
  });
}
