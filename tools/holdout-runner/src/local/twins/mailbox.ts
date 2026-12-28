import type { ConnectionOptions } from 'node:tls';
import { ImapFlow } from 'imapflow';
import MailComposer from 'nodemailer/lib/mail-composer';
import { z } from 'zod';
import { SetupError } from '../../target.ts';
import {
  guardDriver,
  notEmpty,
  type TwinCallBounds,
  type TwinChannel,
  type TwinDriver,
  type TwinDriverContext,
  type TwinSecrets,
  twinError,
  twinSettings,
} from './driver.ts';

/** The compose `greenmail` service's IMAPS port on the host (WP-406b). */
export const DEFAULT_GREENMAIL_IMAPS = '127.0.0.1:3993';

/** The sender (and recipient) of every message the runner drops. */
export const RUNNER_ADDRESS = 'holdout-runner@runner.spur.invalid';

/** Where and how the driver reaches a mailbox over IMAP; secrets go only here. */
export interface MailboxConnectOptions {
  host: string;
  port: number;
  /** Implicit TLS; otherwise STARTTLS, which must succeed. */
  secure: boolean;
  tls: ConnectionOptions;
  user: string;
  pass: string;
  timeoutMs: number;
}

/** One logged-in IMAP connection; unit tests pass an in-memory stand-in. */
export interface MailboxSession {
  /** Messages in `mailbox`; false when it does not exist. */
  count(mailbox: string): Promise<number | false>;
  create(mailbox: string): Promise<void>;
  append(mailbox: string, raw: Buffer): Promise<void>;
  /** Deletes every message of `mailbox`. */
  clear(mailbox: string): Promise<void>;
  /** Logs out. Never throws. */
  close(): Promise<void>;
}

export type MailboxConnect = (options: MailboxConnectOptions) => Promise<MailboxSession>;

export interface MailboxTwinOptions {
  /** `host:port` of the IMAPS endpoint of the GreenMail behind `pop3` channels. */
  greenmailImaps?: string;
  connect?: MailboxConnect;
  /** WP-608j: the operation and close bounds of the driver's calls. */
  bounds?: TwinCallBounds;
}

/** TLS for every runner connection to a mail twin: chain and host checked, TLS 1.2 or later. */
export function mailboxTlsOptions(
  host: string,
  caCertificate: string | undefined,
): ConnectionOptions {
  return {
    host,
    // An IP address is checked against the certificate's IP entries, without SNI.
    servername: /^[\d.]+$|:/.test(host) ? undefined : host,
    rejectUnauthorized: true,
    minVersion: 'TLSv1.2',
    ...(caCertificate === undefined ? {} : { ca: caCertificate }),
  };
}

/** The part of an imapflow client a mailbox session uses; unit tests pass a stand-in. */
export interface ImapClient {
  mailboxOpen(path: string): Promise<{ exists: number }>;
  list(options: { listOnly: true }): Promise<ImapListEntry[]>;
  mailboxCreate(path: string): Promise<unknown>;
  /** False when the server refused the message. */
  append(path: string, content: Buffer): Promise<unknown>;
  messageDelete(range: string): Promise<unknown>;
  logout(): Promise<void>;
  close(): void;
}

/** One mailbox of a `LIST` answer, as imapflow gives it. */
export interface ImapListEntry {
  path: string;
  delimiter?: string | undefined;
  flags?: Set<string> | undefined;
}

/** True when a `LIST` entry is `mailbox`, with the server's delimiter in place of `/` or `.`. */
function sameMailbox(entry: ImapListEntry, mailbox: string): boolean {
  if (mailbox.toUpperCase() === 'INBOX') return entry.path.toUpperCase() === 'INBOX';
  if (entry.path === mailbox) return true;
  const d = entry.delimiter;
  return d !== undefined && d !== '' && entry.path === mailbox.replace(/[/.]/g, d);
}

/**
 * SPEC-Q-395 point 1: whether a failed `SELECT` of `mailbox` means it does not exist. Yes when
 * the server says `NONEXISTENT`, or when it answers a plain `NO` (GreenMail gives no response
 * code) and a `LIST` shows no such mailbox. Anything else, a `NO` for a mailbox the `LIST` shows
 * (a permission error) included, is a failure, so a refusal is never taken for a missing mailbox.
 */
async function missingMailbox(
  client: ImapClient,
  mailbox: string,
  error: unknown,
): Promise<boolean> {
  const e = (error ?? {}) as { serverResponseCode?: unknown; responseStatus?: unknown };
  if (e.serverResponseCode === 'NONEXISTENT') return true;
  if (e.responseStatus !== 'NO' || e.serverResponseCode !== undefined) return false;
  const listed = await client.list({ listOnly: true });
  return !listed.some(
    (entry) =>
      sameMailbox(entry, mailbox) &&
      ![...(entry.flags ?? [])].some((f) => f.toUpperCase() === '\\NONEXISTENT'),
  );
}

/** A mailbox session on a logged-in IMAP client: `count`, `clear` and `prepare` share one rule. */
export function imapSession(client: ImapClient): MailboxSession {
  const open = async (mailbox: string): Promise<number | false> => {
    try {
      return (await client.mailboxOpen(mailbox)).exists;
    } catch (error) {
      if (await missingMailbox(client, mailbox, error)) return false;
      throw error;
    }
  };
  return {
    count: open,
    async create(mailbox) {
      await client.mailboxCreate(mailbox);
    },
    async append(mailbox, raw) {
      if ((await client.append(mailbox, raw)) === false) throw new Error('append refused');
    },
    async clear(mailbox) {
      const exists = await open(mailbox);
      if (exists !== false && exists > 0) await client.messageDelete('1:*');
    },
    async close() {
      try {
        await client.logout();
      } catch {
        client.close();
      }
    },
  };
}

/** Real connections: imapflow, with no logger so nothing of the session is written anywhere. */
export const imapflowConnect: MailboxConnect = async (o) => {
  const client = new ImapFlow({
    host: o.host,
    port: o.port,
    secure: o.secure,
    ...(o.secure ? {} : { doSTARTTLS: true }),
    tls: o.tls,
    auth: { user: o.user, pass: o.pass },
    logger: false,
    disableAutoIdle: true,
    connectionTimeout: o.timeoutMs,
    greetingTimeout: o.timeoutMs,
    socketTimeout: o.timeoutMs * 4,
  });
  client.on('error', () => {});
  try {
    await client.connect();
  } catch (error) {
    client.close();
    throw error;
  }
  return imapSession(client);
};

const mailConnection = {
  host: z.string().min(1),
  port: z.number().int().min(1).max(65_535).optional(),
  security: z.enum(['tls', 'starttls']).default('tls'),
  caCertificate: z.string().min(1).optional(),
  timeoutMs: z.number().int().positive().default(30_000),
};
const imapSchema = z.looseObject({
  ...mailConnection,
  mailbox: z.string().min(1).default('INBOX'),
});
const pop3Schema = z.looseObject(mailConnection);

interface Mailbox {
  /** The channel's own host, for the claim key. */
  host: string;
  mailbox: string;
  connect: Omit<MailboxConnectOptions, 'user' | 'pass'>;
}

/** `host:port`, or `[v6]:port`. */
export function parseHostPort(value: string): { host: string; port: number } | undefined {
  const match = /^(\[[0-9a-fA-F:.]+\]|[^:[\]\s]+):(\d{1,5})$/.exec(value);
  const port = Number(match?.[2]);
  if (match === null || !(port >= 1 && port <= 65_535)) return undefined;
  return { host: (match[1] as string).replace(/^\[|\]$/g, ''), port };
}

const CERTIFICATE_CODE = /CERT|SELF_SIGNED|ALTNAME|UNABLE_TO_|ISSUER/;

/** A failure while connecting, as a message that names no host, user or secret (AC6). */
function connectFailure(channel: TwinChannel, error: unknown): SetupError {
  const e = (error ?? {}) as { authenticationFailed?: unknown; code?: unknown };
  if (e.authenticationFailed === true) return twinError(channel, 'twin refused the login');
  if (typeof e.code === 'string' && CERTIFICATE_CODE.test(e.code)) {
    return twinError(channel, 'twin certificate does not match');
  }
  // A twin offering no TLS fails here too (AC3, REQ-SEC-004).
  return twinError(channel, `the ${channel.type} twin could not be reached over TLS`);
}

/** The one message a drop puts in the mailbox: the file as its only attachment. */
export function composeDrop(scenario: string, name: string, bytes: Uint8Array): Promise<Buffer> {
  return new MailComposer({
    from: RUNNER_ADDRESS,
    to: RUNNER_ADDRESS,
    subject: `Spur holdout ${scenario}`,
    text: 'A file dropped by the Spur holdout runner.',
    attachments: [
      { filename: name, content: Buffer.from(bytes), contentType: 'application/octet-stream' },
    ],
  })
    .compile()
    .build();
}

/**
 * The `imap` and `pop3` twin (WP-314e): GreenMail, reached over IMAP with TLS as the channel's user.
 * An `imap` channel's own endpoint is used with its security (STARTTLS must succeed); a `pop3`
 * channel's mailbox is the INBOX of the same GreenMail, reached at its IMAPS endpoint from the
 * runner's environment, since the channel names only its POP3 port. Each step opens and closes its
 * own connection. Failures name the channel and type only (AC6).
 */
export function createMailboxDriver(
  options: MailboxTwinOptions = {},
  context: TwinDriverContext = { scenario: 'run' },
): TwinDriver {
  const connect = options.connect ?? imapflowConnect;
  const imaps = options.greenmailImaps ?? DEFAULT_GREENMAIL_IMAPS;

  const mailboxOf = (channel: TwinChannel): Mailbox => {
    if (channel.type === 'pop3') {
      const s = twinSettings(channel, pop3Schema);
      const endpoint = parseHostPort(imaps);
      if (endpoint === undefined) throw twinError(channel, 'the IMAPS endpoint is invalid');
      return {
        host: s.host,
        mailbox: 'INBOX',
        connect: {
          ...endpoint,
          secure: true,
          tls: mailboxTlsOptions(endpoint.host, s.caCertificate),
          timeoutMs: s.timeoutMs,
        },
      };
    }
    const s = twinSettings(channel, imapSchema);
    const secure = s.security === 'tls';
    return {
      host: s.host,
      mailbox: s.mailbox,
      connect: {
        host: s.host,
        port: s.port ?? (secure ? 993 : 143),
        secure,
        tls: mailboxTlsOptions(s.host, s.caCertificate),
        timeoutMs: s.timeoutMs,
      },
    };
  };

  const credentials = (channel: TwinChannel, secrets: TwinSecrets | undefined) => {
    const user = secrets?.username;
    const pass = secrets?.password;
    if (user === undefined || pass === undefined) {
      throw twinError(channel, 'the manifest has no secret for the twin');
    }
    return { user, pass };
  };

  async function step<T>(
    channel: TwinChannel,
    secrets: TwinSecrets,
    what: string,
    work: (session: MailboxSession, mailbox: string) => Promise<T>,
  ): Promise<T> {
    const m = mailboxOf(channel);
    let session: MailboxSession;
    try {
      session = await connect({ ...m.connect, ...credentials(channel, secrets) });
    } catch (error) {
      if (error instanceof SetupError) throw error;
      throw connectFailure(channel, error);
    }
    try {
      return await work(session, m.mailbox);
    } catch (error) {
      if (error instanceof SetupError) throw error;
      throw twinError(channel, `the ${channel.type} twin failed to ${what}`);
    } finally {
      await session.close().catch(() => {});
    }
  }

  const driver: TwinDriver = {
    needsSecret: true,
    claimKey(channel, secrets) {
      const m = mailboxOf(channel);
      // `imap` and `pop3` channels on one GreenMail account share its INBOX.
      return `mail:${m.host.toLowerCase()}:${credentials(channel, secrets).user}:${m.mailbox}`;
    },
    prepare: (channel, secrets) =>
      step(channel, secrets, 'prepare the location', async (session, mailbox) => {
        // SPEC-Q-395 point 1: a missing mailbox is created, as a missing folder is.
        let count = await session.count(mailbox);
        if (count === false) {
          await session.create(mailbox);
          count = 0;
        }
        if (count > 0) throw notEmpty(channel);
      }),
    drop: (channel, secrets, name, bytes) =>
      step(channel, secrets, 'drop a file', async (session, mailbox) => {
        await session.append(mailbox, await composeDrop(context.scenario, name, bytes));
      }),
    list: async (channel) => {
      throw twinError(channel, `the ${channel.type} twin is inbound only`);
    },
    clean: (channel, secrets) =>
      step(channel, secrets, 'clean', async (session, mailbox) => {
        await session.clear(mailbox);
      }),
    async close() {},
  };
  return guardDriver(driver, options.bounds);
}
