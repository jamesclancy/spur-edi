import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Readable } from 'node:stream';
import type { HostedHandler } from './hosted.ts';

// The hosted server's local Node entry point (WP-819): Node's own `http` module (ADR-013
// condition 4) turns each request into a web Request for the handler and streams its Response
// back, so server-sent events reach the client as they are written.

/** The web Request for a Node request; `origin` is the server's public origin. */
export function toWebRequest(req: IncomingMessage, origin: string, signal: AbortSignal): Request {
  const headers = new Headers();
  for (const [name, value] of Object.entries(req.headers)) {
    if (value === undefined) continue;
    for (const item of [value].flat()) headers.append(name, item);
  }
  const method = req.method ?? 'GET';
  const hasBody = method !== 'GET' && method !== 'HEAD';
  return new Request(new URL(req.url ?? '/', origin), {
    method,
    headers,
    signal,
    ...(hasBody
      ? { body: Readable.toWeb(req) as ReadableStream<Uint8Array>, duplex: 'half' as const }
      : {}),
  });
}

/** Writes a web Response to a Node response, streaming its body. */
export async function writeWebResponse(response: Response, res: ServerResponse): Promise<void> {
  const headers: Record<string, string> = {};
  response.headers.forEach((value, name) => {
    headers[name] = value;
  });
  res.writeHead(response.status, headers);
  if (response.body === null) {
    res.end();
    return;
  }
  const reader = response.body.getReader();
  res.on('close', () => void reader.cancel().catch(() => {}));
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    res.write(value);
  }
  res.end();
}

/**
 * Serves `handler` on `host:port` (port 0 picks a free one). `origin` is the public origin the
 * handler sees in request URLs; by default the listening address.
 */
export async function serveHosted(
  handler: HostedHandler,
  options: { port: number; host: string; origin?: string },
): Promise<{ server: Server; url: URL; close(): Promise<void> }> {
  let origin = options.origin ?? '';
  const server = createServer((req, res) => {
    const aborted = new AbortController();
    res.on('close', () => aborted.abort());
    void handler
      .handle(toWebRequest(req, origin, aborted.signal))
      .then((response) => writeWebResponse(response, res))
      .catch(() => {
        if (!res.headersSent) res.writeHead(500, { 'content-type': 'application/json' });
        res.end();
      });
  });
  await new Promise<void>((resolve) => server.listen(options.port, options.host, resolve));
  const { port } = server.address() as AddressInfo;
  const local = new URL(`http://${options.host}:${port}`);
  if (origin === '') origin = local.origin;
  return {
    server,
    url: local,
    async close() {
      await handler.close();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
