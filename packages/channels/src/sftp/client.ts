import { type Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { isSpurError, SpurError } from '@spur/domain';
import SftpClient, { type SftpConnectConfig } from 'ssh2-sftp-client';
import { ChannelFailure, toChannelError } from '../errors.ts';
import { sendStep, tidyStep } from '../stop.ts';
import { withTimeout } from '../test-connection.ts';
import type { Secrets } from '../types.ts';
import { createHostKeyVerifier, type HostKeyVerifier, hostKeyMismatchError } from './host-key.ts';
import type { SftpConnectionSettings } from './settings.ts';

/** One entry of a remote folder listing. */
export interface SftpEntry {
  name: string;
  type: 'file' | 'directory' | 'other';
  size: number;
  modifiedAt: Date;
}

/**
 * One authenticated SFTP connection. Every method fails with a catalogue `SpurError` whose
 * message is fixed and safe (never the library's text, which can name paths or hosts).
 */
export interface SftpSession {
  /** Entries of one folder, not recursive. */
  list(path: string): Promise<SftpEntry[]>;
  /** Size of a path, or undefined when it does not exist. */
  stat(path: string): Promise<{ size: number } | undefined>;
  /** A lazy download stream; it fails with CHANNEL_UNREACHABLE when the transfer stalls. */
  read(path: string): Readable;
  /**
   * Writes the stream to a path, replacing it; fails when the transfer stalls. An abort stops the
   * transfer and leaves the connection open, so the caller can remove the partial file.
   */
  write(path: string, source: Readable, signal?: AbortSignal): Promise<void>;
  /** Renames a path; `overwrite` replaces an existing target where the server allows it. */
  rename(from: string, to: string, overwrite: boolean): Promise<void>;
  delete(path: string): Promise<void>;
  /** Closes the connection, by force soon after an abort. Never throws. */
  end(signal?: AbortSignal): Promise<void>;
}

/** Opens a session; an abort stops the attempt and closes its socket. */
export type SftpConnect = (
  s: SftpConnectionSettings,
  secrets: Secrets,
  signal?: AbortSignal,
) => Promise<SftpSession>;

/** Stands in for a signal the caller did not give. */
const NEVER = new AbortController().signal;

const AUTH_FAILED = /authentication methods failed/i;
const HANDSHAKE_TIMEOUT = /timed out while waiting for handshake/i;
/** ssh2's error when the server closes the socket before its SSH banner (no error code). */
const LOST_BEFORE_HANDSHAKE = /connection lost before handshake/i;
const KEY_UNREADABLE =
  /cannot parse privatekey|unsupported key format|no passphrase given|bad passphrase|malformed/i;

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : '');

/** Maps a failure while connecting: host key, authentication, key format, then transport. */
export function toSftpConnectError(error: unknown, verifier?: HostKeyVerifier): SpurError {
  if (verifier?.refused !== undefined) return hostKeyMismatchError(verifier.refused);
  if (isSpurError(error)) return error;
  const message = messageOf(error);
  const code = (error as { code?: unknown } | undefined)?.code;
  if (AUTH_FAILED.test(message) || code === 'ERR_BAD_AUTH') {
    return toChannelError(new ChannelFailure('auth'));
  }
  if (HANDSHAKE_TIMEOUT.test(message)) return toChannelError(new ChannelFailure('timeout'));
  if (LOST_BEFORE_HANDSHAKE.test(message)) return toChannelError(new ChannelFailure('reset'));
  if (KEY_UNREADABLE.test(message)) {
    return new SpurError('CONFIG_INVALID', 'The private key could not be read', {
      details: { field: 'privateKey' },
    });
  }
  return toSftpOperationError(error);
}

/** SFTP status codes (draft-ietf-secsh-filexfer-02 section 7) that this adapter tells apart. */
const SFTP_PERMISSION_DENIED = 3;

/** Maps a failure of an operation on an open connection. */
export function toSftpOperationError(error: unknown): SpurError {
  if (isSpurError(error)) return error;
  const code = (error as { code?: unknown } | undefined)?.code;
  if (code === 'EACCES' || code === SFTP_PERMISSION_DENIED) {
    return toChannelError(new ChannelFailure('rejected'));
  }
  // ssh2 fails every request still pending when the connection closes with "No response from
  // server" (no error code): a connection dropped mid-operation is an outage, not a fault.
  if (
    /unexpected (end|close) event|no sftp connection|no response from server/i.test(
      messageOf(error),
    )
  ) {
    return toChannelError(new ChannelFailure('reset'));
  }
  return toChannelError(error);
}

const S_IFMT = 0o170000;
const S_IFREG = 0o100000;
const S_IFDIR = 0o040000;

/** File type from the mode bits; servers that omit them get the `ls -l` type letter. */
export function entryType(mode: number | undefined, longname: string): SftpEntry['type'] {
  const bits = mode === undefined ? undefined : mode & S_IFMT;
  if (bits === S_IFREG || (bits === undefined && longname.startsWith('-'))) return 'file';
  if (bits === S_IFDIR || (bits === undefined && longname.startsWith('d'))) return 'directory';
  return 'other';
}

function toEntry(entry: {
  filename: string;
  longname: string;
  attrs: { mode?: number; size?: number; mtime?: number };
}): SftpEntry {
  return {
    name: entry.filename,
    type: entryType(entry.attrs.mode || undefined, entry.longname),
    size: entry.attrs.size ?? 0,
    modifiedAt: new Date((entry.attrs.mtime ?? 0) * 1000),
  };
}

/** The part of the sftp client that a rename uses. */
export interface SftpRenameClient {
  posixRename(from: string, to: string): Promise<unknown>;
  rename(from: string, to: string): Promise<unknown>;
  delete(path: string, notFoundOK?: boolean): Promise<unknown>;
}

/** ssh2 throws this when the server did not advertise the extension. */
const EXTENSION_UNSUPPORTED = /does not support this extended request/i;

/**
 * Renames a remote path. With `overwrite`, an existing target is replaced atomically through
 * posix-rename@openssh.com. Only a server that lacks that extension falls back to deleting the
 * target and renaming; any other failure (source gone, permission denied, dropped connection)
 * is rethrown and leaves the target in place.
 */
export async function renameRemote(
  client: SftpRenameClient,
  from: string,
  to: string,
  overwrite: boolean,
): Promise<void> {
  // SPEC-Q-098: `overwrite` replaces an existing target (post-action move, re-send).
  if (overwrite) {
    try {
      await client.posixRename(from, to);
      return;
    } catch (error) {
      if (!EXTENSION_UNSUPPORTED.test(messageOf(error))) throw toSftpOperationError(error);
    }
    await client.delete(to, true);
  }
  await client.rename(from, to);
}

/** A timer that fires once unless kicked again within `ms`. */
function watchdog(ms: number, expire: () => void) {
  let timer: NodeJS.Timeout | undefined;
  const kick = (): void => {
    clearTimeout(timer);
    timer = setTimeout(expire, ms);
    timer.unref();
  };
  return { kick, stop: () => clearTimeout(timer) };
}

/** Connection options for ssh2; secrets go only here, never into logs or errors. */
export function sftpConnectConfig(
  s: SftpConnectionSettings,
  secrets: Secrets,
  verifier: HostKeyVerifier,
): SftpConnectConfig {
  const { password, privateKey, passphrase } = secrets;
  if (password === undefined && privateKey === undefined) {
    throw new SpurError('CONFIG_INVALID', 'The sftp channel needs a password or a private key', {
      details: { missing: ['password', 'privateKey'] },
    });
  }
  return {
    host: s.host,
    port: s.port,
    username: s.username,
    ...(password === undefined ? {} : { password }),
    ...(privateKey === undefined ? {} : { privateKey }),
    ...(passphrase === undefined ? {} : { passphrase }),
    tryKeyboard: false,
    readyTimeout: s.connectTimeoutMs,
    hostVerifier: (key: Buffer) => verifier.verify(key),
  };
}

/** Opens one SFTP connection with the host key pinned (REQ-CH-006). */
export const connectSftp: SftpConnect = async (s, secrets, signal = NEVER) => {
  const verifier = createHostKeyVerifier(s.hostKeys);
  const config = sftpConnectConfig(s, secrets, verifier);
  // Errors after connect (a dropped connection) surface through the pending operation.
  const client = new SftpClient('spur', { error: () => {} });
  const destroy = (): void => {
    try {
      client.client.destroy();
    } catch {
      // Already closed.
    }
  };
  try {
    // The ssh2 ready timeout covers the handshake; this one also covers a stuck subsystem.
    await sendStep(signal, () => withTimeout(client.connect(config), s.connectTimeoutMs + 1_000), {
      stop: destroy,
    });
  } catch (error) {
    destroy();
    throw toSftpConnectError(error, verifier);
  }
  return createSftpSession(client, s.operationTimeoutMs, destroy);
};

/**
 * Watches an SSH connection for its close. ssh2 answers the requests pending at that moment
 * with an error, but a request made after it (the next chunk of a paused download or upload,
 * the close of a file handle) is never answered, so every operation also races `lost`.
 */
export interface ConnectionWatch {
  readonly isLost: () => boolean;
  /** Rejects with a `reset` ChannelFailure once the connection has closed. */
  readonly lost: Promise<never>;
  /**
   * Calls `listener` once the connection closes (at once if it has). Returns the unsubscribe
   * function: every user calls it when it finishes, so a poll that shares one connection over
   * many files does not keep each file's streams alive until the connection closes.
   */
  onLost(listener: () => void): () => void;
  /** Listeners still waiting for the close. */
  listenerCount(): number;
}

export function watchConnection(connection: Pick<NodeJS.EventEmitter, 'once'>): ConnectionWatch {
  let isLost = false;
  const listeners = new Set<() => void>();
  let reject: (error: ChannelFailure) => void = () => {};
  const lost = new Promise<never>((_, r) => {
    reject = r;
  });
  // Nothing may be waiting when a session that ended normally closes.
  lost.catch(() => {});
  connection.once('close', () => {
    isLost = true;
    reject(new ChannelFailure('reset'));
    const waiting = [...listeners];
    listeners.clear();
    for (const listener of waiting) listener();
  });
  return {
    isLost: () => isLost,
    lost,
    onLost(listener) {
      if (isLost) {
        listener();
        return () => {};
      }
      // A wrapper, so the same function registered twice is still two subscriptions.
      const once = (): void => listener();
      listeners.add(once);
      return () => {
        listeners.delete(once);
      };
    },
    listenerCount: () => listeners.size,
  };
}

/** A session over a connected client; `connection` watches its close. Exported for tests. */
export function createSftpSession(
  client: SftpClient,
  timeoutMs: number,
  destroy: () => void,
  connection: ConnectionWatch = watchConnection(client.client),
): SftpSession {
  /** Rejects with `reset` if the connection closes before `stop` is called. */
  const untilLost = (onLost: () => void = () => {}) => {
    let stop: () => void = () => {};
    const lost = new Promise<never>((_, reject) => {
      stop = connection.onLost(() => {
        onLost();
        reject(new ChannelFailure('reset'));
      });
    });
    lost.catch(() => {});
    return { lost, stop };
  };
  const op = async <T>(work: () => Promise<T>): Promise<T> => {
    const watch = untilLost();
    try {
      return await withTimeout(Promise.race([work(), watch.lost]), timeoutMs);
    } catch (error) {
      if (error instanceof ChannelFailure && error.kind === 'timeout') destroy();
      throw toSftpOperationError(error);
    } finally {
      watch.stop();
    }
  };
  const sftp = () => {
    if (client.sftp === undefined) throw new ChannelFailure('reset');
    return client.sftp;
  };

  return {
    list: (path) =>
      op(
        () =>
          new Promise<SftpEntry[]>((resolve, reject) => {
            sftp().readdir(path, (error, entries) => {
              if (error) reject(error);
              else resolve(entries.map(toEntry));
            });
          }),
      ),
    stat: (path) =>
      op(async () => {
        try {
          return { size: (await client.stat(path)).size };
        } catch (error) {
          if ((error as { code?: unknown }).code === 'ENOENT') return undefined;
          throw error;
        }
      }),
    read(path) {
      const source = sftp().createReadStream(path);
      const dog = watchdog(timeoutMs, () => {
        // Stalled only when the consumer has read everything and no data arrives.
        if (out.readableLength > 0 || out.writableLength > 0) dog.kick();
        else {
          destroy();
          out.destroy(toSftpOperationError(new ChannelFailure('timeout')));
        }
      });
      // A pass-through, not a 'data' listener on the source, keeps the source paused
      // until the caller reads.
      const out = new Transform({
        transform(chunk, _encoding, done) {
          dog.kick();
          done(null, chunk);
        },
      });
      let ended = false;
      source.on('error', (error: Error) => out.destroy(toSftpOperationError(error)));
      source.once('end', () => {
        ended = true;
        dog.stop();
      });
      // A download cut short never ends normally, so a partial file is never taken as whole.
      const unsubscribe = connection.onLost(() => {
        if (!ended) out.destroy(toSftpOperationError(new ChannelFailure('reset')));
      });
      out.once('close', () => {
        unsubscribe();
        dog.stop();
        source.destroy();
      });
      source.pipe(out);
      dog.kick();
      return out;
    },
    write: (path, source, signal = NEVER) => {
      if (connection.isLost())
        return Promise.reject(toSftpOperationError(new ChannelFailure('reset')));
      const target = sftp().createWriteStream(path, { flags: 'w' });
      const controller = new AbortController();
      const dog = watchdog(timeoutMs, () => {
        destroy();
        controller.abort(new ChannelFailure('timeout'));
      });
      const progress = new Transform({
        transform(chunk, _encoding, done) {
          dog.kick();
          done(null, chunk);
        },
      });
      dog.kick();
      const piping = pipeline(source, progress, target, {
        signal: AbortSignal.any([signal, controller.signal]),
      });
      // After a drop the pipeline may never settle: the write stream waits for an answer to
      // closing its handle. The loss settles the write; the streams are destroyed so the
      // source is released.
      piping.catch(() => {});
      const watch = untilLost(() => {
        for (const stream of [source, progress, target]) stream.destroy();
      });
      return Promise.race([piping, watch.lost])
        .catch((error: unknown) => {
          throw toSftpOperationError(controller.signal.aborted ? controller.signal.reason : error);
        })
        .finally(() => {
          watch.stop();
          dog.stop();
        });
    },
    rename: (from, to, overwrite) => op(() => renameRemote(client, from, to, overwrite)),
    delete: (path) =>
      op(async () => {
        await client.delete(path);
      }),
    async end(signal = NEVER) {
      try {
        await tidyStep(signal, () => withTimeout(client.end(), timeoutMs));
      } catch {
        destroy();
      }
      if (signal.aborted) destroy();
    },
  };
}

// SPEC-Q-098: section 11 gives the adapter no end-of-poll call, so the connection closes
// once idle rather than in one `finally` around the poll.
/**
 * One lazily opened connection shared by the listing, downloads and post-actions of one poll.
 * Each use holds it; when the last use finishes, it is closed after `idleMs` unless another
 * use starts first. A transport failure closes it, so the next use reconnects.
 */
export interface SftpSessionHolder {
  use<T>(work: (session: SftpSession) => Promise<T>): Promise<T>;
  /** A download stream that holds the connection until the stream closes. */
  read(path: string): Promise<Readable>;
  close(): void;
}

export function createSessionHolder(
  open: () => Promise<SftpSession>,
  idleMs: number,
): SftpSessionHolder {
  let session: Promise<SftpSession> | undefined;
  let holds = 0;
  let idle: NodeJS.Timeout | undefined;

  const close = (): void => {
    clearTimeout(idle);
    const current = session;
    session = undefined;
    void current?.then((s) => s.end()).catch(() => {});
  };
  const acquire = (): Promise<SftpSession> => {
    holds++;
    clearTimeout(idle);
    if (session === undefined) {
      const opening = open();
      session = opening;
      opening.catch(() => {
        if (session === opening) session = undefined;
      });
    }
    return session;
  };
  // Only a transport failure closes the shared connection; a refused file does not.
  const closeIfBroken = (error: unknown): void => {
    if (!isSpurError(error) || error.code === 'CHANNEL_UNREACHABLE') close();
  };
  const release = (): void => {
    holds--;
    if (holds === 0) {
      idle = setTimeout(close, idleMs);
      idle.unref();
    }
  };

  return {
    async use(work) {
      try {
        return await work(await acquire());
      } catch (error) {
        closeIfBroken(error);
        throw error;
      } finally {
        release();
      }
    },
    async read(path) {
      let stream: Readable;
      try {
        stream = (await acquire()).read(path);
      } catch (error) {
        release();
        closeIfBroken(error);
        throw error;
      }
      stream.once('error', (error) => closeIfBroken(toSftpOperationError(error)));
      stream.once('close', release);
      return stream;
    },
    close,
  };
}
