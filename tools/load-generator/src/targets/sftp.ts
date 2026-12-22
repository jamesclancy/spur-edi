import { createHash } from 'node:crypto';
import { posix } from 'node:path';
import SftpClient from 'ssh2-sftp-client';
import type { LoadTarget } from './types.ts';

export interface SftpTargetOptions {
  host: string;
  port: number;
  username: string;
  password: string;
  dir: string;
  /** Parallel SFTP sessions; files go to them in turn. */
  sessions: number;
  /** Pinned host key fingerprints (base64 SHA-256, `SHA256:` optional); empty refuses. */
  hostKeys: readonly string[];
}

/** Base64 SHA-256 of a raw host key, without padding. */
const fingerprint = (key: Buffer): string =>
  createHash('sha256').update(key).digest('base64').replace(/=+$/, '');

/**
 * The SFTP twin: a small pool of sessions, each uploading to a temporary name, then renaming.
 * Every session checks the server key against the pins; with no pins it never dials.
 */
export async function sftpTarget(o: SftpTargetOptions): Promise<LoadTarget> {
  const pins = o.hostKeys
    .map((k) =>
      k
        .trim()
        .replace(/^SHA256:/, '')
        .replace(/=+$/, ''),
    )
    .filter(Boolean);
  if (pins.length === 0) throw new Error('SFTP connection failed: no host keys are pinned');
  const clients: SftpClient[] = [];
  try {
    for (let i = 0; i < o.sessions; i += 1) {
      const client = new SftpClient(`spur-load-${i}`);
      clients.push(client);
      await client.connect({
        host: o.host,
        port: o.port,
        username: o.username,
        password: o.password,
        readyTimeout: 20_000,
        hostVerifier: (key: Buffer) => pins.includes(fingerprint(key)),
      });
    }
    await clients[0]?.mkdir(o.dir, true);
  } catch {
    await Promise.all(clients.map((c) => c.end().catch(() => undefined)));
    throw new Error('SFTP connection failed');
  }
  let next = 0;
  return {
    async send(name, bytes) {
      const client = clients[next % clients.length] as SftpClient;
      next += 1;
      const temp = posix.join(o.dir, `.${name}.part`);
      await client.put(bytes, temp);
      await client.rename(temp, posix.join(o.dir, name));
    },
    close: async () => {
      await Promise.all(clients.map((c) => c.end().catch(() => undefined)));
    },
  };
}
