import { createServer, type RequestListener } from 'node:http';
import type { Socket } from 'node:net';

export interface StallServer {
  endpoint: string;
  /** Requests whose headers arrived, retries included. */
  requests: number;
  /** Connections accepted so far. */
  connections: number;
  /** Body bytes received so far. */
  received: number;
  openSockets(): number;
  close(): Promise<void>;
}

/** An HTTP server on a random port that counts requests and, without `reply`, never answers. */
export async function startStallServer(
  options: { reply?: RequestListener; withholdContinue?: boolean } = {},
): Promise<StallServer> {
  const sockets = new Set<Socket>();
  const http = createServer((req, res) => {
    server.requests += 1;
    req.on('data', (chunk: Buffer) => {
      server.received += chunk.length;
    });
    req.on('error', () => {});
    req.on('end', () => options.reply?.(req, res));
  });
  if (options.withholdContinue === true) {
    http.on('checkContinue', () => {
      server.requests += 1;
    });
  }
  http.on('connection', (socket) => {
    server.connections += 1;
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve));
  const address = http.address();
  if (address === null || typeof address === 'string') throw new Error('no port');
  const server: StallServer = {
    endpoint: `http://127.0.0.1:${address.port}`,
    requests: 0,
    connections: 0,
    received: 0,
    openSockets: () => sockets.size,
    close: () =>
      new Promise((resolve) => {
        http.close(() => resolve());
        for (const socket of sockets) socket.destroy();
      }),
  };
  return server;
}
