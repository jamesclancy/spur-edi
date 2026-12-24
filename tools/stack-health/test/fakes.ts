import {
  createServer as createHttpServer,
  type IncomingMessage,
  type ServerResponse,
} from 'node:http';
import type { AddressInfo } from 'node:net';
import { createServer as createTcpServer, type Socket } from 'node:net';
import type { StackConfig } from '../src/config.ts';

export interface Fake {
  port: number;
  close(): Promise<void>;
}

/** A TCP server on a random port that runs `onConnection` for each client. */
export async function fakeTcp(onConnection: (socket: Socket) => void): Promise<Fake> {
  const sockets = new Set<Socket>();
  const server = createTcpServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => undefined);
    onConnection(socket);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    port: (server.address() as AddressInfo).port,
    close: () =>
      new Promise((resolve) => {
        for (const s of sockets) s.destroy();
        server.close(() => resolve());
      }),
  };
}

export interface Captured {
  method: string;
  url: string;
  headers: IncomingMessage['headers'];
  body: string;
}

export type Handler = (req: Captured, res: ServerResponse) => void;

/** An HTTP server on a random port; every request is recorded in `requests`. */
export async function fakeHttp(handler: Handler): Promise<Fake & { requests: Captured[] }> {
  const requests: Captured[] = [];
  const server = createHttpServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const captured = {
        method: req.method ?? '',
        url: req.url ?? '',
        headers: req.headers,
        body: Buffer.concat(chunks).toString('utf8'),
      };
      requests.push(captured);
      handler(captured, res);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    port: (server.address() as AddressInfo).port,
    requests,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

export function json(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

/** A config whose every port is `port`; tests override the one they exercise. */
export function testConfig(ports: Partial<StackConfig['ports']> = {}): StackConfig {
  const closed = 1;
  return {
    host: '127.0.0.1',
    ports: {
      postgres: closed,
      dynamodb: closed,
      opensearch: closed,
      s3: closed,
      elasticmq: closed,
      oidc: closed,
      smtp: closed,
      imaps: closed,
      pop3s: closed,
      sftp: closed,
      ftp: closed,
      ...ports,
    },
    postgres: { user: 'spur_app', password: 'dev-only-test', database: 'spur' },
    aws: { region: 'us-east-1', accessKeyId: 'devonlytest', secretAccessKey: 'dev-only-test' },
    mailTlsCa: '',
  };
}

/** A fixed clock for signing. */
export const clock = (): Date => new Date('2026-12-21T00:00:00Z');
