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
}

/** The SFTP twin: a small pool of sessions, each uploading to a temporary name, then renaming. */
export async function sftpTarget(o: SftpTargetOptions): Promise<LoadTarget> {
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
