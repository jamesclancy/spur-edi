import { isSpurError, SpurError } from '@spur/domain';
import nodemailer from 'nodemailer';
import { z } from 'zod';
import { commonOutboundShape } from '../common-settings.ts';
import {
  type ConnectTarget,
  connectEach,
  connectTargets,
  type DestinationOptions,
  logSendRefusals,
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
const subjectHelp =
  'Subject line. May use {partner}, {messageType}, {controlRef}, {businessRef}, {artifactId}, {date:YYYYMMDD} and {time:HHmmss}; {counter} is not allowed. Default {artifactId}.';

export const smtpOutboundSettingsSchema = z.strictObject({
  ...commonOutboundShape,
  ...mailConnectionShape,
  from: z.email().describe('Sender address of each mail.'),
  to: addresses.describe(
    'Recipient addresses, 1 to 50. Each mail carries the file as one attachment.',
  ),
  cc: addresses.optional().describe('Copy recipient addresses, 1 to 50.'),
  /** REQ-CH-001 placeholders except `{counter}`. */
  subject: z
    .string()
    .min(1)
    .max(500)
    .default('{artifactId}')
    .superRefine((value, ctx) => {
      const issue = subjectTemplateIssue(value);
      if (issue !== undefined) ctx.addIssue({ code: 'custom', message: issue });
    })
    .describe(subjectHelp),
  body: z
    .string()
    .max(10_000)
    .default('')
    .describe('Plain text body of each mail, up to 10000 characters. Default empty.'),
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

/** Socket errors that only the TCP connect itself reports: the address refused or is unreachable. */
const TCP_CONNECT_CODES = new Set([
  'ECONNREFUSED',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'EHOSTDOWN',
  'EADDRNOTAVAIL',
]);
/** nodemailer timeouts (its `timeoutType`) that end an attempt before the server greeted. */
const PRE_GREETING_TIMEOUTS = new Set(['CONNECT_TIMEOUT', 'GREETING_TIMEOUT']);

/**
 * A failure that may move on to the next address (WP-414): only one before the server greeted,
 * that is a TCP connect error (`syscall: connect`) or a connect or greeting timeout. nodemailer
 * tags `command: 'CONN'` on any connection failure, also a close or timeout after EHLO, AUTH or
 * the message data, so the command alone does not say the session never started; trying another
 * address then could send the credentials again or deliver the message twice.
 */
export function smtpConnectStepMovesOn(error: unknown): boolean {
  const e = (error ?? {}) as {
    command?: unknown;
    code?: unknown;
    syscall?: unknown;
    originalCode?: unknown;
    timeoutType?: unknown;
  };
  if (e.command !== 'CONN') return false;
  if (e.code === 'ESOCKET') {
    return e.syscall === 'connect' && TCP_CONNECT_CODES.has(String(e.originalCode));
  }
  return e.code === 'ETIMEDOUT' && PRE_GREETING_TIMEOUTS.has(String(e.timeoutType));
}

/**
 * A nodemailer transport to the checked address; TLS verifies the configured host name.
 * `connectTimeoutMs` is nodemailer's `connectionTimeout`, which bounds the whole setup (TCP
 * connect, greeting and TLS upgrade) as one deadline: a later address gets what is left.
 * Exported for tests.
 */
export function smtpTransport(
  s: MailConnectionSettings,
  secrets: Secrets,
  target: ConnectTarget,
  connectTimeoutMs: number = s.timeoutMs,
) {
  const { username, password } = secrets;
  return nodemailer.createTransport({
    host: target.host,
    port: mailPort(s, SMTP_DEFAULT_PORTS),
    secure: s.security === 'tls',
    requireTLS: s.security === 'starttls',
    tls: mailTlsOptions(s, target),
    ...(username === undefined ? {} : { auth: { user: username, pass: password ?? '' } }),
    connectionTimeout: connectTimeoutMs,
    greetingTimeout: connectTimeoutMs,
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
 * address and connects to the checked addresses in order, the next one only when the connect
 * step fails, within the timeout in all (WP-414).
 */
export function createSmtpOutboundAdapter(
  options: DestinationOptions,
): OutboundChannelAdapter<SmtpOutboundSettings> {
  const targetsFor = async (s: SmtpOutboundSettings, secrets: Secrets) => {
    requireCredentialPair(secrets);
    return connectTargets(options, s.host);
  };
  return {
    type: SMTP_CHANNEL_TYPE,
    settings: withDestinationHost(smtpOutboundSettingsSchema, options.destinations),
    secretFields: SMTP_SECRET_FIELDS,
    supportsRename: false,
    send: logSendRefusals(async (ctx, file, s, secrets) => {
      const { signal } = ctx;
      throwIfStopped(signal);
      const startedAt = ctx.clock.now();
      const subject = await renderSubject(s.subject, file, ctx);
      const targets = await sendStep(signal, () => targetsFor(s, secrets));
      let messageId: string;
      try {
        const info = await connectEach(
          targets,
          s.timeoutMs,
          async (target, remainingMs) => {
            const mailer = smtpTransport(s, secrets, target, remainingMs);
            const cancel = new AbortController();
            let content: Awaited<ReturnType<typeof openSource>> | undefined;
            try {
              // Each attempt reads the file afresh: a failed connect may have opened it.
              const source = await openSource(signal, file);
              content = source;
              const message = {
                from: s.from,
                to: s.to,
                ...(s.cc === undefined ? {} : { cc: s.cc }),
                subject,
                text: s.body,
                attachments: [
                  {
                    filename: file.filename,
                    content: source,
                    contentType: file.contentType ?? 'application/octet-stream',
                  },
                ],
                signal: cancel.signal,
              };
              return await sendStep(signal, () => mailer.sendMail(message), {
                stop: () => {
                  // Once the whole file is read, the relay may already have the message: wait for its reply.
                  if (source.readableEnded) return;
                  cancel.abort();
                  source.destroy();
                },
              });
            } catch (error) {
              if (content !== undefined && !content.readableEnded) content.destroy();
              throw error;
            } finally {
              cancel.abort();
              mailer.close();
            }
          },
          { movesOn: smtpConnectStepMovesOn, signal },
        );
        messageId = String(info.messageId);
      } catch (error) {
        throw toSmtpError(error);
      }
      return {
        remoteName: file.filename,
        remoteId: messageId,
        bytes: file.size,
        startedAt,
        completedAt: ctx.clock.now(),
      };
    }),
    async test(s, secrets) {
      const targets = await targetsFor(s, secrets);
      try {
        await connectEach(
          targets,
          s.timeoutMs,
          async (target, remainingMs) => {
            const mailer = smtpTransport(s, secrets, target, remainingMs);
            try {
              await mailer.verify();
            } finally {
              mailer.close();
            }
          },
          { movesOn: smtpConnectStepMovesOn },
        );
      } catch (error) {
        throw toSmtpError(error);
      }
      return { ok: true, latencyMs: null, errorCode: null, message: null };
    },
  };
}
