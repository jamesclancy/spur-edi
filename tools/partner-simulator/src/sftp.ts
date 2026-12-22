import { createHash } from 'node:crypto';
import { posix } from 'node:path';
import SftpClient from 'ssh2-sftp-client';
import type { RemoteFolder } from './remote.ts';

export interface SftpEndpoint {
  host: string;
  port: number;
  username: string;
  password: string;
  /** Pinned host key fingerprints (base64 SHA-256, as `ssh-keygen -l` prints without `SHA256:`). */
  hostKeys?: readonly string[];
  readyTimeoutMs?: number;
}

/** Base64 SHA-256 of a raw host key, without padding. */
export const hostKeyFingerprint = (key: Buffer): string =>
  createHash('sha256').update(key).digest('base64').replace(/=+$/, '');

/**
 * Opens one SFTP session as a RemoteFolder. Host keys are pinned when given; the twins use
 * dev-only keys (docker/sftp/dev-only-host-keys). Errors carry fixed messages, never paths.
 */
export async function connectSftpFolder(endpoint: SftpEndpoint): Promise<RemoteFolder> {
  const client = new SftpClient('spur-partner-simulator');
  const pins = endpoint.hostKeys?.map((k) => k.replace(/^SHA256:/, '').replace(/=+$/, ''));
  try {
    await client.connect({
      host: endpoint.host,
      port: endpoint.port,
      username: endpoint.username,
      password: endpoint.password,
      readyTimeout: endpoint.readyTimeoutMs ?? 20_000,
      ...(pins && pins.length > 0
        ? { hostVerifier: (key: Buffer) => pins.includes(hostKeyFingerprint(key)) }
        : {}),
    });
  } catch {
    await client.end().catch(() => undefined);
    throw new Error('SFTP connection failed');
  }
  const guard = async <T>(what: string, op: () => Promise<T>): Promise<T> => {
    try {
      return await op();
    } catch {
      throw new Error(`SFTP ${what} failed`);
    }
  };
  return {
    put: (dir, name, bytes) =>
      guard('upload', async () => {
        await client.mkdir(dir, true);
        await client.put(Buffer.from(bytes), posix.join(dir, name));
      }),
    list: (dir) =>
      guard('list', async () => {
        if ((await client.exists(dir)) !== 'd') return [];
        const entries = await client.list(dir);
        return entries
          .filter((e) => e.type === '-')
          .map((e) => e.name)
          .sort();
      }),
    get: (dir, name) =>
      guard('download', async () => {
        const data: unknown = await client.get(posix.join(dir, name));
        // An empty file (one still being written) comes back as no data.
        return Buffer.isBuffer(data) ? data : Buffer.alloc(0);
      }),
    close: async () => {
      await client.end().catch(() => undefined);
    },
  };
}
