import { createServer, type Socket } from 'node:net';
import { describe, expect, it } from 'vitest';
import { connectSftpFolder, hostKeyFingerprint } from '../src/sftp.ts';
import { onCleanup } from './helpers.ts';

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
  onCleanup(async () => {
    for (const s of sockets) s.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const address = server.address();
  return {
    port: typeof address === 'object' && address ? address.port : 0,
    connections: () => count,
  };
}

describe('SFTP host key pinning (AC2, AC5)', () => {
  it('AC2 AC5 refuses to connect when no host keys are pinned, without dialling the server', async () => {
    const { port, connections } = await countingServer();
    const endpoint = { host: '127.0.0.1', port, username: 'spur', password: 'test-only' };
    for (const hostKeys of [undefined, [], ['', '  '], ['SHA256:']]) {
      await expect(connectSftpFolder({ ...endpoint, hostKeys })).rejects.toThrow(
        'SFTP connection failed: no host keys are pinned',
      );
    }
    expect(connections()).toBe(0);
  });

  it('AC2 AC5 fingerprints a key as base64 SHA-256 without padding', () => {
    expect(hostKeyFingerprint(Buffer.from('key'))).toBe(
      'LHDhK3oGRvkiefQnx7OOczTY5Tic/xZ6HcMOc/gmtoM',
    );
  });
});
