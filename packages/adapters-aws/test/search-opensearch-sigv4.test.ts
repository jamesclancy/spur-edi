import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { openSearchTransport } from '../src/index.ts';

// ADR-005: the managed OpenSearch domain takes only SigV4-signed requests. A local HTTP server
// records what the transport sends; the credentials are placeholders, not secrets.

const CREDENTIALS = { accessKeyId: 'AKIDEXAMPLE', secretAccessKey: 'placeholder-secret-key' };

let server: Server;
let node: string;
const received: IncomingHttpHeaders[] = [];

beforeAll(async () => {
  server = createServer((req, res) => {
    received.push(req.headers);
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"acknowledged":true}');
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  node = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

describe('openSearchTransport SigV4 (WP-604)', () => {
  it('ADR-005 AC6 with sigv4 every request carries a SigV4 header for es and the region', async () => {
    received.length = 0;
    const transport = openSearchTransport(node, {
      sigv4: { region: 'eu-west-1', service: 'es', getCredentials: async () => CREDENTIALS },
    });
    await transport.request({ method: 'GET', path: '/_cluster/health' });
    await transport.request({ method: 'POST', path: '/artifacts-*/_search', body: { size: 0 } });
    await transport.request({ method: 'POST', path: '/_bulk', bulkBody: [{ index: {} }, {}] });
    expect(received).toHaveLength(3);
    for (const headers of received) {
      expect(headers.authorization).toMatch(
        /^AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE\/\d{8}\/eu-west-1\/es\/aws4_request, SignedHeaders=[a-z0-9;-]*host[a-z0-9;-]*, Signature=[0-9a-f]{64}$/,
      );
      expect(headers['x-amz-date']).toMatch(/^\d{8}T\d{6}Z$/);
      expect(headers['x-amz-content-sha256']).toMatch(/^[0-9a-f]{64}$/);
    }
  });

  it('ADR-005 AC6 without sigv4 requests are unsigned', async () => {
    received.length = 0;
    await openSearchTransport(node).request({ method: 'GET', path: '/_cluster/health' });
    expect(received).toHaveLength(1);
    expect(received[0]?.authorization).toBeUndefined();
    expect(received[0]?.['x-amz-date']).toBeUndefined();
  });

  it('REQ-CON-003 a sigv4 region that is not an AWS region is CONFIG_INVALID', () => {
    expect(() => openSearchTransport(node, { sigv4: { region: 'Mars' } })).toThrow(
      expect.objectContaining({ code: 'CONFIG_INVALID' }),
    );
    // The default chain is only asked for credentials on the first request.
    expect(openSearchTransport(node, { sigv4: { region: 'eu-west-1' } })).toHaveProperty('request');
  });
});
