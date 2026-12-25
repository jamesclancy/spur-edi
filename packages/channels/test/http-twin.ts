import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

/** One request the partner twin saw. */
export interface SeenRequest {
  method: string;
  path: string;
  headers: IncomingMessage['headers'];
  body: Buffer;
}

export interface TwinReply {
  status: number;
  body?: string;
  headers?: Record<string, string>;
  /** Wait this long before answering, in real milliseconds. */
  delayMs?: number;
  /** Read the whole request body, then destroy the socket without an answer. */
  reset?: boolean;
}

/**
 * Fake partner endpoint and OAuth2 token endpoint for `http-out` tests, on a random port.
 * `/partner` stores each body under its Content-Disposition file name and checks the
 * Authorization header; `/token` issues bearer tokens for one client id and secret.
 */
export class HttpTwin {
  readonly seen: SeenRequest[] = [];
  readonly files = new Map<string, Buffer>();
  /** Authorization header `/partner` accepts; undefined accepts anything. */
  expectAuth: string | undefined;
  /** Queue of replies for `/partner`; when empty the reply is 200. */
  replies: TwinReply[] = [];
  client = { id: 'client-1', secret: 'client-secret-value' };
  tokenLifetimeSeconds = 3600;
  tokensIssued = 0;
  /** Tokens `/partner` accepts (when `acceptIssuedTokens`). */
  validTokens = new Set<string>();
  acceptIssuedTokens = false;
  /** When set, `/token` answers 200 and streams chunks of this many bytes until the client stops. */
  tokenStreamChunkBytes: number | undefined;
  /** Bytes `/token` has written in streaming mode. */
  tokenBytesWritten = 0;
  /** Set when the client closed a streaming `/token` answer. */
  tokenStreamClosed = false;
  url = '';
  #server: Server | undefined;

  async start(): Promise<this> {
    this.#server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const body = Buffer.concat(chunks);
        const path = (req.url ?? '/').split('?')[0] ?? '/';
        this.seen.push({ method: req.method ?? '', path, headers: req.headers, body });
        if (path === '/token' && this.tokenStreamChunkBytes !== undefined) {
          this.#streamToken(res, this.tokenStreamChunkBytes);
          return;
        }
        if (path === '/token') {
          const expected = `Basic ${Buffer.from(`${this.client.id}:${this.client.secret}`).toString('base64')}`;
          if (req.headers.authorization !== expected) {
            res.writeHead(401, { 'content-type': 'application/json' });
            res.end('{"error":"invalid_client"}');
            return;
          }
          this.tokensIssued += 1;
          const token = `tok-${this.tokensIssued}-${'x'.repeat(16)}`;
          this.validTokens.add(token);
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              access_token: token,
              token_type: 'Bearer',
              expires_in: this.tokenLifetimeSeconds,
            }),
          );
          return;
        }
        const auth = req.headers.authorization;
        const authOk = this.acceptIssuedTokens
          ? auth !== undefined && this.validTokens.has(auth.replace(/^Bearer /, ''))
          : this.expectAuth === undefined || auth === this.expectAuth;
        if (!authOk) {
          res.writeHead(401);
          res.end();
          return;
        }
        const reply =
          req.method === 'POST' || req.method === 'PUT' ? this.replies.shift() : undefined;
        if (reply?.reset === true) {
          req.socket.destroy();
          return;
        }
        const answer = () => {
          const status = reply?.status ?? 200;
          if (status >= 200 && status < 300 && (req.method === 'POST' || req.method === 'PUT')) {
            const disposition = String(req.headers['content-disposition'] ?? '');
            const name = /filename="([^"]*)"/.exec(disposition)?.[1] ?? 'unnamed';
            this.files.set(name, body);
          }
          res.writeHead(status, reply?.headers ?? {});
          res.end(reply?.body ?? '');
        };
        if (reply?.delayMs !== undefined) setTimeout(answer, reply.delayMs);
        else answer();
      });
    });
    await new Promise<void>((resolve) => this.#server?.listen(0, '127.0.0.1', resolve));
    const { port } = this.#server.address() as AddressInfo;
    this.url = `http://127.0.0.1:${port}`;
    return this;
  }

  /** An endless 200 body: one chunk at a time, waiting for the socket to drain. */
  #streamToken(res: ServerResponse, chunkBytes: number): void {
    const chunk = Buffer.alloc(chunkBytes, 0x61);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.on('close', () => {
      this.tokenStreamClosed = true;
    });
    const write = (): void => {
      while (!res.destroyed) {
        this.tokenBytesWritten += chunk.length;
        if (!res.write(chunk)) {
          res.once('drain', write);
          return;
        }
      }
    };
    write();
  }

  partnerRequests(): SeenRequest[] {
    return this.seen.filter((r) => r.path === '/partner');
  }

  async close(): Promise<void> {
    const server = this.#server;
    if (server === undefined) return;
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

/** A URL on a port nothing listens on: bind a random port, then free it. */
export async function closedPortUrl(): Promise<string> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return `http://127.0.0.1:${port}/partner`;
}
