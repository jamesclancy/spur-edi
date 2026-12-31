import type { ConnectionOptions } from 'node:tls';
import { z } from 'zod';
import type { ConnectTarget } from '../destination/index.ts';
import type { SecretField } from '../types.ts';
import { MAX_MAIL_MESSAGE_BYTES } from './mime.ts';

// Settings shared by the mail channel types (section 11, WP-406). Every connection uses TLS
// 1.2 or later (REQ-SEC-004): implicit TLS, or STARTTLS that must succeed. There is no clear
// text mode.

export const MAIL_SECURITY = ['tls', 'starttls'] as const;
export type MailSecurity = (typeof MAIL_SECURITY)[number];

export const MAIL_DEFAULT_TIMEOUT_MS = 30_000;

const PEM_CERTIFICATE =
  /^-----BEGIN CERTIFICATE-----\r?\n[A-Za-z0-9+/=\r\n]+-----END CERTIFICATE-----\s*$/;

/** Connection fields of `smtp`, `imap` and `pop3`. */
export const mailConnectionShape = {
  host: z
    .string()
    .min(1)
    .max(253)
    .describe(
      'Host name or IP address of the mail server. A destination inside the deployment is refused (REQ-CH-013).',
    ),
  /** Defaults to the protocol's port for the chosen security. */
  port: z
    .number()
    .int()
    .min(1)
    .max(65_535)
    .optional()
    .describe("TCP port. Unset means the protocol's standard port for the chosen security."),
  security: z
    .enum(MAIL_SECURITY)
    .default('tls')
    .describe(
      'tls connects with TLS from the start; starttls upgrades the connection and fails if the server cannot. Nothing is sent in clear text. Default tls.',
    ),
  /** PEM CA certificate (a public value) trusted instead of the system roots. */
  caCertificate: z
    .string()
    .max(65_536)
    .regex(PEM_CERTIFICATE, 'caCertificate must be a PEM certificate')
    .optional()
    .describe(
      'PEM CA certificate trusted in place of the system roots, for a server with a private CA. A public value, not a secret.',
    ),
  /** Limit for connecting and for each command without an answer. */
  timeoutMs: z
    .number()
    .int()
    .min(1_000)
    .max(300_000)
    .default(MAIL_DEFAULT_TIMEOUT_MS)
    .describe(
      'Milliseconds allowed for connecting, and for each command to be answered. Default 30000.',
    ),
};

export interface MailConnectionSettings {
  host: string;
  port?: number | undefined;
  security: MailSecurity;
  caCertificate?: string | undefined;
  timeoutMs: number;
}

/** Sender addresses (`a@b.example`) or whole domains (`@b.example`), matched case-insensitively. */
export const allowedSendersSchema = z
  .array(
    z.union([z.email(), z.string().regex(/^@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/, 'Expected @domain')]),
  )
  .min(1)
  .max(100)
  .describe(
    'Sender addresses (a@b.example) or whole domains (@b.example) whose mail is read, 1 to 100, case insensitive. Mail from anyone else is skipped and remembered.',
  );

/** Fields every mail inbound type adds to the common inbound settings. */
export const mailInboundShape = {
  /** Mail is complete when it is delivered, so nothing waits for a second listing by default. */
  minAgeSeconds: z
    .number()
    .int()
    .nonnegative()
    .max(86_400)
    .default(0)
    .describe(
      'Seconds a new message must have waited before it is read. Mail is complete on delivery, so the default is 0; at most 86400.',
    ),
  /** Largest raw message read; a larger one fails with CHANNEL_REJECTED (default 50 MB). */
  maxMessageBytes: z
    .number()
    .int()
    .positive()
    .max(MAX_MAIL_MESSAGE_BYTES)
    .default(MAX_MAIL_MESSAGE_BYTES)
    .describe(
      'Largest raw message read, in bytes; a larger one fails with CHANNEL_REJECTED. Default and maximum 52428800 (50 MB).',
    ),
};

export const MAIL_SECRET_FIELDS: readonly SecretField[] = [
  { name: 'username', required: true, description: 'Mailbox user name' },
  { name: 'password', required: true, description: 'Mailbox password' },
];

/** The port for the chosen security when none is set. */
export function mailPort(
  s: Pick<MailConnectionSettings, 'port' | 'security'>,
  defaults: Record<MailSecurity, number>,
): number {
  return s.port ?? defaults[s.security];
}

/**
 * TLS options: chain and host name validation, TLS 1.2 or later (REQ-SEC-004). `target` is
 * where the socket goes (the checked address under an enforced destination policy); the
 * server name for SNI and the certificate check stays the configured host (REQ-CH-006).
 */
export function mailTlsOptions(
  s: Pick<MailConnectionSettings, 'host' | 'caCertificate'>,
  target: Pick<ConnectTarget, 'host'> = { host: s.host },
): ConnectionOptions {
  return {
    host: target.host,
    servername: /^[\d.]+$|:/.test(s.host) ? undefined : s.host,
    rejectUnauthorized: true,
    minVersion: 'TLSv1.2',
    ...(s.caCertificate === undefined ? {} : { ca: s.caCertificate }),
  };
}

/** True when `from` is allowed; no list allows every sender, a missing sender is refused. */
export function senderAllowed(allowed: readonly string[] | undefined, from: string | undefined) {
  if (allowed === undefined) return true;
  if (from === undefined) return false;
  const address = from.toLowerCase();
  const domain = address.slice(address.lastIndexOf('@'));
  return allowed.some((entry) => {
    const lower = entry.toLowerCase();
    return lower.startsWith('@') ? domain === lower : address === lower;
  });
}
