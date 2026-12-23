import { type AddressInfo, createServer } from 'node:net';
import { expect, it } from 'vitest';
import { waitForGreeting } from './ftp-greeting.ts';

it('REQ-ENG-006 the FTP twin start-up retries when the port closes before the greeting (WP-410)', async () => {
  let connections = 0;
  const server = createServer((socket) => {
    socket.on('error', () => {});
    if (++connections === 1) socket.end();
    else socket.write('220 ready\r\n');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    await waitForGreeting('127.0.0.1', (server.address() as AddressInfo).port, 10);
    expect(connections).toBe(2);
  } finally {
    server.close();
  }
});
