import { Readable } from 'node:stream';
import { ChannelFailure } from '../src/errors.ts';
import type { SftpConnect, SftpSession } from '../src/sftp/client.ts';
import { toSftpConnectError } from '../src/sftp/client.ts';
import { createHostKeyVerifier, hostKeyFingerprint } from '../src/sftp/host-key.ts';
import { type FakeRemote, readAll } from '../testing/index.ts';

/** Raw host key blob of the memory server; any bytes do for fingerprinting. */
export const MEMORY_HOST_KEY = Buffer.from('memory-sftp-host-key-blob');
export const MEMORY_FINGERPRINT = hostKeyFingerprint(MEMORY_HOST_KEY);

export interface MemorySftpStats {
  connects: number;
  open: number;
  authAttempts: number;
  /** Run before each session operation; throw to simulate a failure. */
  beforeOp?: (op: string, path: string) => void;
}

/**
 * An `SftpConnect` over a FakeRemote: checks the pinned host key first, then the password,
 * as an SSH server does, and counts connections so tests can check reuse and closing.
 */
export function memorySftp(remote: FakeRemote): { connect: SftpConnect; stats: MemorySftpStats } {
  const stats: MemorySftpStats = { connects: 0, open: 0, authAttempts: 0 };
  const connect: SftpConnect = async (s, secrets) => {
    stats.connects++;
    const verifier = createHostKeyVerifier(s.hostKeys);
    try {
      if (!verifier.verify(MEMORY_HOST_KEY)) throw new Error('Host denied');
      stats.authAttempts++;
      await remote.connect(secrets);
    } catch (error) {
      throw toSftpConnectError(error, verifier);
    }
    stats.open++;
    let ended = false;
    const op = (name: string, path: string): void => {
      if (ended) throw new ChannelFailure('reset');
      stats.beforeOp?.(name, path);
    };
    const session: SftpSession = {
      async list(path) {
        op('list', path);
        return remote.list(path).map((p) => {
          const file = remote.files.get(p);
          return {
            name: p.slice(p.lastIndexOf('/') + 1),
            type: 'file' as const,
            size: file?.bytes.length ?? 0,
            modifiedAt: file?.modifiedAt ?? new Date(0),
          };
        });
      },
      async stat(path) {
        op('stat', path);
        const file = remote.files.get(path);
        return file === undefined ? undefined : { size: file.bytes.length };
      },
      read(path) {
        op('read', path);
        return Readable.from([Buffer.from(remote.read(path) ?? new Uint8Array())]);
      },
      async write(path, source) {
        op('write', path);
        remote.write(path, await readAll(source));
      },
      async rename(from, to, overwrite) {
        op('rename', from);
        if (!overwrite && remote.files.has(to)) throw new ChannelFailure('rejected');
        remote.rename(from, to);
      },
      async delete(path) {
        op('delete', path);
        remote.remove(path);
      },
      async end() {
        if (!ended) stats.open--;
        ended = true;
      },
    };
    return session;
  };
  return { connect, stats };
}
