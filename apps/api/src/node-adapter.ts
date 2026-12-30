import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { Readable } from 'node:stream';

type NodeHandler = (req: IncomingMessage, res: ServerResponse) => void;
type FetchHandler = (request: Request) => Promise<Response>;

/** The Fetch `Request` for a Node request, body streamed unchanged (raw bytes for http-in). */
export function toFetchRequest(req: IncomingMessage, base: string): Request {
  const headers = new Headers();
  for (const [name, value] of Object.entries(req.headers)) {
    for (const v of [value ?? []].flat()) headers.append(name, v);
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
  res.end(response.body === null ? new Uint8Array() : await response.bytes());
}

const INBOUND = /^\/inbound\/[^/]+\/[^/]+\/?(?:\?.*)?$/;
const SYNC = /^\/sync\//;

export interface LocalServerOptions {
  /** The Yoga instance: `/graphql`, `/healthz`, `/readyz`. */
  graphql: NodeHandler;
  /** WP-405 `http-in` handler for `POST /inbound/{tenant}/{channel}` (Q-052 point 1). */
  inbound?: FetchHandler;
  /** WP-821 `/sync/{tenant}/{validate|translate}` (REQ-API-015); it authenticates itself. */
  sync?: FetchHandler;
  port: number;
  host: string;
}

/**
 * The local API server (section 4): `POST /inbound/...` goes to the http-in handler and
 * `/sync/...` to the synchronous endpoints (WP-821), outside GraphQL and its authentication, with
 * the request unchanged and the handler's response sent as it is; everything else goes to Yoga.
 */
export async function startLocalServer(options: LocalServerOptions): Promise<Server> {
  const { inbound, sync } = options;
  let base = '';
  const server = createServer((req, res) => {
    const handler =
      inbound && req.method === 'POST' && INBOUND.test(req.url ?? '')
        ? inbound
        : sync && SYNC.test(req.url ?? '')
          ? sync
          : undefined;
    if (handler) {
      handler(toFetchRequest(req, base))
        .then((response) => writeResponse(res, response))
        .catch(() => {
          if (!res.headersSent) res.statusCode = 500;
          res.end();
        });
      return;
    }
    options.graphql(req, res);
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port, options.host, () => resolve());
  });
  const address = server.address();
  base = `http://${options.host}:${typeof address === 'object' && address ? address.port : options.port}`;
  return server;
}
