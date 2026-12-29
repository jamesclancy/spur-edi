import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

/** One request the receiver saw. */
export interface ReceivedRequest {
  path: string;
  headers: IncomingMessage['headers'];
  body: Buffer;
}

/**
 * The HTTP twin of a tenant's webhook receiver, on a random loopback port: records every
 * request and answers with the next queued status (200 when none), plus a body when set.
 */
export class WebhookReceiver {
  readonly seen: ReceivedRequest[] = [];
  replies: { status: number; body?: string; headers?: Record<string, string> }[] = [];
  /** Answered when the queue is empty. */
  fallback = 200;
  url = '';
  #server: Server | undefined;

  async start(): Promise<this> {
    this.#server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const path = (req.url ?? '/').split('?')[0] ?? '/';
        this.seen.push({ path, headers: req.headers, body: Buffer.concat(chunks) });
        const reply = this.replies.shift() ?? { status: this.fallback };
        res.writeHead(reply.status, reply.headers ?? {});
        res.end(reply.body ?? '');
      });
    });
    await new Promise<void>((resolve) => this.#server?.listen(0, '127.0.0.1', resolve));
    this.url = `http://127.0.0.1:${(this.#server.address() as AddressInfo).port}`;
    return this;
  }

  async close(): Promise<void> {
    const server = this.#server;
    if (server === undefined) return;
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}
