import { isSpurError, SpurError } from '@spur/domain';
import { ImapFlow } from 'imapflow';
import { connectEach, connectTargets, type DestinationOptions } from '../destination/index.ts';
import { ChannelFailure, toChannelError } from '../errors.ts';
import { type MailConnectionSettings, mailPort, mailTlsOptions } from '../mail/settings.ts';
import { withTimeout } from '../test-connection.ts';
import type { Secrets } from '../types.ts';

// The part of imapflow the `imap` channel uses, behind an interface so unit tests can replace
// it. Every method fails with a catalogue SpurError whose message is fixed and safe.

export const IMAP_DEFAULT_PORTS = { tls: 993, starttls: 143 } as const;

export interface ImapMessageInfo {
  uid: number;
  size: number;
  internalDate: Date;
}

export interface ImapSearch {
  /** Only messages without `\Seen`. */
  unseen: boolean;
  from?: string | undefined;
  subject?: string | undefined;
}

/** One authenticated IMAP connection with `mailbox` selected. */
export interface ImapSession {
  /** UIDVALIDITY of the selected mailbox, as a decimal string. */
  readonly uidValidity: string;
  search(query: ImapSearch): Promise<ImapMessageInfo[]>;
  /** The raw message, without setting `\Seen` (BODY.PEEK). */
  download(uid: number): Promise<Buffer>;
  delete(uid: number): Promise<void>;
  move(uid: number, mailbox: string): Promise<void>;
  markSeen(uid: number): Promise<void>;
  /** Logs out. Never throws. */
  close(): Promise<void>;
}

export interface ImapConnectSettings extends MailConnectionSettings {
  mailbox: string;
  maxMessageBytes: number;
  /**
   * The name TLS verifies when `host` is the checked address; absent, `host` is the name.
   * Set by `checkedImapConnect`.
   */
  servername?: string | undefined;
  /**
   * Limit for the whole connect (TCP, TLS, greeting and login, which imapflow runs as one
   * step); absent, the usual timeouts apply. Set by `checkedImapConnect` for a later address,
   * which gets what is left of the timeout (WP-414, Q-625).
   */
  connectTimeoutMs?: number | undefined;
}

export type ImapConnect = (s: ImapConnectSettings, secrets: Secrets) => Promise<ImapSession>;

/**
 * `connect` behind the destination policy (REQ-SEC-012, CR-038): every connection (poll,
 * post-action, test) resolves the host and checks each address first. The connect function is
 * given a checked address as `host` and the configured name as `servername`; the addresses are
 * tried in order, the next one only when one refuses the connection or cannot be reached,
 * within the timeout in all (WP-414).
 */
export function checkedImapConnect(options: DestinationOptions, connect: ImapConnect): ImapConnect {
  return async (s, secrets) => {
    const targets = await connectTargets(options, s.host);
    return connectEach(targets, s.timeoutMs, (target, remainingMs) =>
      connect(
        {
          ...s,
          host: target.host,
          servername: target.servername ?? s.servername,
          ...(remainingMs < s.timeoutMs ? { connectTimeoutMs: remainingMs } : {}),
        },
        secrets,
      ),
    );
  };
}

const TIMEOUT_CODES = new Set([
  'CONNECT_TIMEOUT',
  'GREETING_TIMEOUT',
  'UPGRADE_TIMEOUT',
  'ETIMEOUT',
]);
const RESET_CODES = new Set([
  'NoConnection',
  'EConnectionClosed',
  'ClosedAfterConnectText',
  'ClosedAfterConnectTLS',
]);

/** Maps an imapflow failure to a catalogue error (REQ-CON-004). */
export function toImapError(error: unknown): SpurError {
  if (isSpurError(error)) return error;
  const e = (error ?? {}) as {
    authenticationFailed?: boolean;
    tlsFailed?: boolean;
    code?: unknown;
    serverResponseCode?: unknown;
  };
  if (e.authenticationFailed === true) return toChannelError(new ChannelFailure('auth'));
  if (e.tlsFailed === true || e.code === 'STARTTLS_INJECTION') {
    return toChannelError(new ChannelFailure('tls'));
  }
  if (typeof e.code === 'string' && TIMEOUT_CODES.has(e.code)) {
    return toChannelError(new ChannelFailure('timeout'));
  }
  if (typeof e.code === 'string' && RESET_CODES.has(e.code)) {
    return toChannelError(new ChannelFailure('reset'));
  }
  if (e.code === 'LiteralTooLarge' || e.code === 'ResponseTooLarge') {
    return toChannelError(new ChannelFailure('rejected'));
  }
  if (e.serverResponseCode === 'NONEXISTENT') {
    return new SpurError('CONFIG_INVALID', 'The mailbox does not exist', {
      details: { setting: 'mailbox' },
    });
  }
  return toChannelError(error);
}

const wrap = async <T>(work: () => Promise<T>): Promise<T> => {
  try {
    return await work();
  } catch (error) {
    throw toImapError(error);
  }
};

/** Connects with imapflow, authenticates and selects the mailbox. */
export const connectImap: ImapConnect = async (s, secrets) => {
  // The configured name verifies the certificate; the socket goes to `s.host`.
  const named = { host: s.servername ?? s.host, caCertificate: s.caCertificate };
  const client = new ImapFlow({
    host: s.host,
    port: mailPort(s, IMAP_DEFAULT_PORTS),
    secure: s.security === 'tls',
    ...(s.security === 'starttls' ? { doSTARTTLS: true } : {}),
    tls: mailTlsOptions(named, { host: s.host }),
    auth: { user: secrets.username ?? '', pass: secrets.password ?? '' },
    logger: false,
    disableAutoIdle: true,
    connectionTimeout: s.connectTimeoutMs ?? s.timeoutMs,
    greetingTimeout: s.connectTimeoutMs ?? s.timeoutMs,
    socketTimeout: s.timeoutMs * 4,
    maxLiteralSize: s.maxMessageBytes + 1024,
  });
  // Failures surface through the awaited calls; this keeps a late socket error from crashing.
  client.on('error', () => {});
  const close = async () => {
    try {
      await client.logout();
    } catch {
      client.close();
    }
  };
  const mailbox = await wrap(async () => {
    try {
      const connecting = client.connect();
      // A later address: the connect as a whole gets only what is left of the timeout.
      await (s.connectTimeoutMs === undefined
        ? connecting
        : withTimeout(connecting, s.connectTimeoutMs));
      return await client.mailboxOpen(s.mailbox);
    } catch (error) {
      client.close();
      throw error;
    }
  });
  const range = (uid: number) => String(uid);
  return {
    uidValidity: String(mailbox.uidValidity),
    search: (query) =>
      wrap(async () => {
        const uids = await client.search(
          {
            ...(query.unseen ? { seen: false } : { all: true }),
            ...(query.from === undefined ? {} : { from: query.from }),
            ...(query.subject === undefined ? {} : { subject: query.subject }),
          },
          { uid: true },
        );
        if (!uids || uids.length === 0) return [];
        const found: ImapMessageInfo[] = [];
        for await (const m of client.fetch(
          uids.join(','),
          { uid: true, size: true, internalDate: true },
          { uid: true },
        )) {
          const date =
            m.internalDate instanceof Date ? m.internalDate : new Date(m.internalDate ?? 0);
          found.push({ uid: m.uid, size: m.size ?? 0, internalDate: date });
        }
        return found.sort((a, b) => a.uid - b.uid);
      }),
    download: (uid) =>
      wrap(async () => {
        const message = await client.fetchOne(range(uid), { source: true }, { uid: true });
        if (!message || message.source === undefined) {
          throw new SpurError('NOT_FOUND', 'The message is no longer in the mailbox');
        }
        return message.source;
      }),
    delete: (uid) =>
      wrap(async () => {
        await client.messageDelete(range(uid), { uid: true });
      }),
    move: (uid, target) =>
      wrap(async () => {
        await client.messageMove(range(uid), target, { uid: true });
      }),
    markSeen: (uid) =>
      wrap(async () => {
        await client.messageFlagsAdd(range(uid), ['\\Seen'], { uid: true });
      }),
    close,
  };
};
