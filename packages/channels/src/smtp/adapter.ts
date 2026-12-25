import { isSpurError, SpurError } from '@spur/domain';
import nodemailer from 'nodemailer';
import { z } from 'zod';
import { commonOutboundShape } from '../common-settings.ts';
import {
  type ConnectTarget,
  connectTarget,
  type DestinationOptions,
  withDestinationHost,
} from '../destination/index.ts';
import { ChannelFailure, toChannelError } from '../errors.ts';
import {
  type MailConnectionSettings,
  mailConnectionShape,
  mailPort,
  mailTlsOptions,
} from '../mail/settings.ts';
import { openSource, sendStep, throwIfStopped } from '../stop.ts';
import type { OutboundChannelAdapter, SecretField, Secrets } from '../types.ts';
import { renderSubject, subjectTemplateIssue } from './subject.ts';

// Section 11 row `smtp` (WP-406): the outbound file travels as one attachment through an SMTP
// relay, with nodemailer. `security: starttls` must upgrade or the send fails; nothing is sent
// in clear text (REQ-SEC-004).

export const SMTP_CHANNEL_TYPE = 'smtp';
export const SMTP_DEFAULT_PORTS = { tls: 465, starttls: 587 } as const;

const addresses = z.array(z.email()).min(1).max(50);

export const smtpOutboundSettingsSchema = z.strictObject({
  ...commonOutboundShape,
  ...mailConnectionShape,
  from: z.email(),
  to: addresses,
  cc: addresses.optional(),
  /** REQ-CH-001 placeholders except `{counter}`. */
  subject: z
    .string()
    .min(1)
    .max(500)
    .default('{artifactId}')
    .superRefine((value, ctx) => {
      const issue = subjectTemplateIssue(value);
      if (issue !== undefined) ctx.addIssue({ code: 'custom', message: issue });
    }),
  body: z.string().max(10_000).default(''),
});
export type SmtpOutboundSettings = z.infer<typeof smtpOutboundSettingsSchema>;

/** Optional: a relay that accepts mail without authentication needs neither. */
export const SMTP_SECRET_FIELDS: readonly SecretField[] = [
  { name: 'username', required: false, description: 'SMTP user name' },
  { name: 'password', required: false, description: 'SMTP password' },
];

/**
 * Maps a nodemailer failure (REQ-CON-004): refused authentication to CHANNEL_AUTH; a
 * permanent 5xx reply to CHANNEL_REJECTED; a transient 4xx reply, connection failures, TLS
 * failures and timeouts to CHANNEL_UNREACHABLE.
 */
export function toSmtpError(error: unknown): SpurError {
  if (isSpurError(error)) return error;
  const e = (error ?? {}) as { code?: unknown; originalCode?: unknown; responseCode?: unknown };
  if (e.code === 'EAUTH') return toChannelError(new ChannelFailure('auth'));
  // A refused STARTTLS carries the server's reply code; it is a TLS failure all the same.
  if (e.code === 'ETLS') return toChannelError(new ChannelFailure('tls'));
  if (typeof e.responseCode === 'number' && e.responseCode >= 400) {
    return toChannelError(new ChannelFailure(e.responseCode >= 500 ? 'rejected' : 'connect'));
  }
  if (typeof e.originalCode === 'string') {
    const mapped = toChannelError(Object.assign(new Error('socket'), { code: e.originalCode }));
    if (mapped.code !== 'INTERNAL') return mapped;
  }
  const kind = (
    { ETIMEDOUT: 'timeout', EDNS: 'dns', ECONNECTION: 'connect', ESOCKET: 'connect' } as const
  )[String(e.code) as 'EDNS'];
  return toChannelError(kind === undefined ? error : new ChannelFailure(kind));
}

function requireCredentialPair(secrets: Secrets): void {
  if ((secrets.username === undefined) !== (secrets.password === undefined)) {
    throw new SpurError('CONFIG_INVALID', 'Set both smtp credential fields or neither', {
      details: { fields: ['username', 'password'] },
    });
  }
}

/** A nodemailer transport to the checked address; TLS verifies the configured host name. */
function transport(s: MailConnectionSettings, secrets: Secrets, target: ConnectTarget) {
  const { username, password } = secrets;
  return nodemailer.createTransport({
    host: target.host,
    port: mailPort(s, SMTP_DEFAULT_PORTS),
    secure: s.security === 'tls',
    requireTLS: s.security === 'starttls',
    tls: mailTlsOptions(s, target),
    ...(username === undefined ? {} : { auth: { user: username, pass: password ?? '' } }),
    connectionTimeout: s.timeoutMs,
    greetingTimeout: s.timeoutMs,
    socketTimeout: s.timeoutMs,
    // Closing drops what is still buffered, so a stopped send writes nothing more.
    socketCloseTimeout: 0,
    logger: false,
    debug: false,
  });
}

/**
 * Outbound `smtp`: one message per file, the file as its only attachment. `options.destinations`
 * is required (REQ-SEC-012, CR-038): each send and test resolves the relay host, checks every
 * address and connects to the checked one.
 */
export function createSmtpOutboundAdapter(
  options: DestinationOptions,
): OutboundChannelAdapter<SmtpOutboundSettings> {
  const open = async (s: SmtpOutboundSettings, secrets: Secrets) => {
    requireCredentialPair(secrets);
    return transport(s, secrets, await connectTarget(options, s.host));
  };
  return {
    type: SMTP_CHANNEL_TYPE,
    settings: withDestinationHost(smtpOutboundSettingsSchema, options.destinations),
    secretFields: SMTP_SECRET_FIELDS,
    supportsRename: false,
    async send(ctx, file, s, secrets) {
      const { signal } = ctx;
      throwIfStopped(signal);
      const startedAt = ctx.clock.now();
      const subject = await renderSubject(s.subject, file, ctx);
      const mailer = await sendStep(signal, () => open(s, secrets));
      const cancel = new AbortController();
      let messageId: string;
      try {
        const content = await openSource(signal, file);
        const message = {
          from: s.from,
          to: s.to,
          ...(s.cc === undefined ? {} : { cc: s.cc }),
          subject,
          text: s.body,
          attachments: [
            {
              filename: file.filename,
              content,
              contentType: file.contentType ?? 'application/octet-stream',
            },
          ],
          signal: cancel.signal,
        };
        const info = await sendStep(signal, () => mailer.sendMail(message), {
          stop: () => {
            // Once the whole file is read, the relay may already have the message: wait for its reply.
            if (content.readableEnded) return;
            cancel.abort();
            content.destroy();
          },
        });
        messageId = String(info.messageId);
      } catch (error) {
        throw toSmtpError(error);
      } finally {
        cancel.abort();
        mailer.close();
      }
      return {
        remoteName: file.filename,
        remoteId: messageId,
        bytes: file.size,
        startedAt,
        completedAt: ctx.clock.now(),
      };
    },
    async test(s, secrets) {
      const mailer = await open(s, secrets);
      try {
        await mailer.verify();
      } catch (error) {
        throw toSmtpError(error);
      } finally {
        mailer.close();
      }
      return { ok: true, latencyMs: null, errorCode: null, message: null };
    },
  };
}
