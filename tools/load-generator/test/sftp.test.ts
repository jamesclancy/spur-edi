import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer, type Socket } from 'node:net';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { main } from '../src/cli.ts';
import { DEV_ONLY_SFTP_HOST_KEYS, parseLoadOptions } from '../src/config.ts';
import { sftpTarget } from '../src/targets/sftp.ts';

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

/** A TCP listener that only counts connections, to show nothing was dialled. */
async function countingServer(): Promise<{ port: number; connections: () => number }> {
  let count = 0;
  const sockets: Socket[] = [];
  const server = createServer((socket) => {
    count += 1;
    sockets.push(socket);
    socket.on('error', () => undefined);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  cleanups.push(async () => {
    for (const s of sockets) s.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const address = server.address();
  return {
    port: typeof address === 'object' && address ? address.port : 0,
    connections: () => count,
  };
}

describe('SFTP host key pinning (AC8)', () => {
  it('AC8 refuses to connect when no host keys are pinned, without dialling the twin', async () => {
    const { port, connections } = await countingServer();
    const base = {
      host: '127.0.0.1',
      port,
      username: 'spur',
      password: 'test-only',
      dir: 'upload/load',
      sessions: 2,
    };
    for (const hostKeys of [[], ['', '  '], ['SHA256:']]) {
      await expect(sftpTarget({ ...base, hostKeys })).rejects.toThrow(
        'SFTP connection failed: no host keys are pinned',
      );
    }
    expect(connections()).toBe(0);
  });

  it("AC8 defaults to the twin's dev-only pins and rejects a value with no fingerprint", async () => {
    expect(parseLoadOptions({ channel: 'sftp' }).sftpHostKeys).toEqual([
      ...DEV_ONLY_SFTP_HOST_KEYS,
    ]);
    expect(
      parseLoadOptions({ channel: 'sftp', sftpHostKeys: ' a , SHA256:b ' }).sftpHostKeys,
    ).toEqual(['a', 'SHA256:b']);
    for (const blank of [' , ', ',']) {
      expect(() => parseLoadOptions({ channel: 'sftp', sftpHostKeys: blank })).toThrow(
        'Invalid load options: sftpHostKeys',
      );
    }
    // From the environment: empty means unset, a blank list fails before anything is sent.
    const err: string[] = [];
    const io = {
      env: { SPUR_LOAD_SFTP_HOST_KEYS: ' , ' },
      out: () => undefined,
      err: (t: string) => err.push(t),
      now: () => 0,
      wallClock: () => new Date(0),
      sleep: async () => undefined,
    };
    expect(await main(['--channel', 'sftp'], io)).toBe(2);
    expect(err.join('')).toContain('Invalid load options: sftpHostKeys');
  });

  it('AC8 the dev-only pins are the fingerprints of the committed twin host keys', () => {
    const keys = ['ssh_host_ed25519_key.pub', 'ssh_host_rsa_key.pub'].map((name) => {
      const file = join(import.meta.dirname, '../../../docker/sftp/dev-only-host-keys', name);
      const blob = readFileSync(file, 'utf8').split(' ')[1] ?? '';
      return createHash('sha256').update(Buffer.from(blob, 'base64')).digest('base64');
    });
    expect(keys.map((k) => k.replace(/=+$/, ''))).toEqual([...DEV_ONLY_SFTP_HOST_KEYS]);
  });
});
