import { readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createMockYoga } from '@spur/api/src/mock-server.ts';

export interface RecordedRequest {
  authorization: string | null;
  tenant: string | null;
  operationName: string | null;
  documentId: string | null;
  hasQuery: boolean;
}

/**
 * The WP-008 mock API behind a recorder. It records what reaches the API (bearer token, tenant
 * header, whether the operation came by hash) and resolves `documentId` from the web build's
 * manifest, standing in for WP-501's trusted documents. GET /__requests returns the record.
 */
export async function startRecordingApi(
  manifestPath: string,
): Promise<{ url: string; server: Server }> {
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as Record<string, string>;
  const yoga = createMockYoga();
  const seen: RecordedRequest[] = [];
  const server = createServer(async (req, res) => {
    if (req.method === 'GET' && req.url === '/__requests') {
      res.setHeader('content-type', 'application/json').end(JSON.stringify(seen));
      return;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as Record<
      string,
      unknown
    >;
    const documentId = typeof body.documentId === 'string' ? body.documentId : null;
    seen.push({
      authorization: req.headers.authorization ?? null,
      tenant: (req.headers['x-spur-tenant'] as string | undefined) ?? null,
      operationName: typeof body.operationName === 'string' ? body.operationName : null,
      documentId,
      hasQuery: typeof body.query === 'string',
    });
    if (documentId !== null) {
      const query = manifest[documentId];
      if (query === undefined) {
        res.statusCode = 400;
        res.end(JSON.stringify({ errors: [{ message: 'PersistedQueryNotFound' }] }));
        return;
      }
      body.query = query;
      delete body.documentId;
    }
    const answer = await yoga.fetch('http://api.test/graphql', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    res.statusCode = answer.status;
    res.setHeader('content-type', 'application/json');
    res.end(await answer.text());
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, server };
}
