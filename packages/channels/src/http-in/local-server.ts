import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Readable } from 'node:stream';
import type { HttpInEdgeContext, HttpInHandler } from './handler.ts';

export interface LocalHttpInServer {
  /** Base URL, for example `http://127.0.0.1:41234`. */
  url: string;
  port: number;
  close(): Promise<void>;
}

export interface LocalHttpInServerOptions {
  /** Default 0: a random free port, so parallel test runs never collide. */
  port?: number;
  host?: string;
  /** Stands in for the edge's verified mTLS identity in tests. */
  edge?: (req: IncomingMessage) => HttpInEdgeContext | undefined;
}

function toRequest(req: IncomingMessage, base: string): Request {
  const headers = new Headers();
  for (const [name, value] of Object.entries(req.headers)) {
    if (value === undefined) continue;
    for (const v of Array.isArray(value) ? value : [value]) headers.append(name, v);
  }
  const method = req.method ?? 'GET';
  const hasBody = method !== 'GET' && method !== 'HEAD';
  return new Request(new URL(req.url ?? '/', base), {
    method,
    headers,
    ...(hasBody
      ? { body: Readable.toWeb(req) as ReadableStream<Uint8Array>, duplex: 'half' as const }
      : {}),
  });
}

async function writeResponse(res: ServerResponse, response: Response): Promise<void> {
  res.statusCode = response.status;
  response.headers.forEach((value, name) => {
    res.setHeader(name, value);
  });
  const body = response.body === null ? new Uint8Array() : await response.bytes();
  res.end(body);
}

/**
 * Serves an `http-in` handler with `node:http` (test helper for integration tests and the
 * WP-408 persona). Not the production mount: WP-501 and WP-602 do that.
 */
export async function startLocalHttpInServer(
  handler: HttpInHandler,
  options: LocalHttpInServerOptions = {},
): Promise<LocalHttpInServer> {
  const host = options.host ?? '127.0.0.1';
  let base = '';
  const server = createServer((req, res) => {
    const respond = async () => {
      const response = await handler(toRequest(req, base), options.edge?.(req));
      await writeResponse(res, response);
    };
    respond().catch(() => {
      if (!res.headersSent) res.statusCode = 500;
      res.end();
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port ?? 0, host, () => resolve());
  });
  const { port } = server.address() as AddressInfo;
  base = `http://${host}:${port}`;
  return {
    url: base,
    port,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.closeAllConnections();
        server.close((error) => (error ? reject(error) : resolve()));
      }),
  };
}
