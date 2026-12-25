// SPEC-Q-581: the built console sends each operation by its persisted document id, as the web
// build's manifest keys it (`sha256:<hex>`, apps/web/src/gql/persisted-documents.json), while the
// API's manifest loader accepts bare hex keys only (apps/api/src/persisted-documents.ts), so no
// API instance can load the web manifest. Until that is settled the runner puts this bridge
// between a scenario's console server and its API: it replaces a known `documentId` by the
// document's text, which a non-production API accepts, and passes everything else on unchanged.
// The product is not changed (WP-314m out of scope).
import { readFile } from 'node:fs/promises';
import { createServer, type IncomingMessage } from 'node:http';
import { z } from 'zod';

const manifestSchema = z.record(z.string().min(1), z.string().min(1));

/** Reads a persisted-document manifest: document id to document text. */
export async function readManifest(path: string): Promise<ReadonlyMap<string, string>> {
  const parsed = manifestSchema.safeParse(JSON.parse(await readFile(path, 'utf8')));
  if (!parsed.success) throw new Error('the web build has no valid persisted-document manifest');
  return new Map(Object.entries(parsed.data));
}

/** A request body with a known `documentId` replaced by its `query` text; any other as is. */
export function withDocumentText(body: Buffer, documents: ReadonlyMap<string, string>): Buffer {
  let json: unknown;
  try {
    json = JSON.parse(body.toString('utf8'));
  } catch {
    return body;
  }
  if (json === null || typeof json !== 'object' || Array.isArray(json)) return body;
  const { documentId, ...rest } = json as Record<string, unknown>;
  const text = typeof documentId === 'string' ? documents.get(documentId) : undefined;
  if (text === undefined) return body;
  return Buffer.from(JSON.stringify({ ...rest, query: text }), 'utf8');
}

/** Request headers the bridge passes on: what the console sends the API (route.ts, graphql.ts). */
const PASSED = ['authorization', 'content-type', 'x-spur-tenant', 'accept'];

async function bodyOf(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks);
}

export interface Bridge {
  /** The GraphQL endpoint the console server calls instead of the API. */
  url: string;
  close(): Promise<void>;
}

/** Starts the bridge to `apiUrl` on a free loopback port. */
export async function startBridge(
  apiUrl: string,
  documents: ReadonlyMap<string, string>,
): Promise<Bridge> {
  const server = createServer((req, res) => {
    void (async () => {
      try {
        const body = await bodyOf(req);
        const headers: Record<string, string> = {};
        for (const name of PASSED) {
          const value = req.headers[name];
          if (typeof value === 'string') headers[name] = value;
        }
        const method = req.method ?? 'GET';
        const upstream = await fetch(apiUrl, {
          method,
          headers,
          ...(method === 'GET' || method === 'HEAD'
            ? {}
            : { body: new Uint8Array(withDocumentText(body, documents)) }),
        });
        res.writeHead(upstream.status, {
          'content-type': upstream.headers.get('content-type') ?? 'application/json',
        });
        res.end(Buffer.from(await upstream.arrayBuffer()));
      } catch {
        res.writeHead(502, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({ errors: [{ message: 'bridge', extensions: { code: 'INTERNAL' } }] }),
        );
      }
    })();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const port = typeof address === 'object' && address !== null ? address.port : 0;
  return {
    url: `http://127.0.0.1:${port}/graphql`,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}
