import { readFileSync } from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createAdapters } from '@spur/adapters-local';
import { hmacSignature } from '@spur/channels';
import type { CompiledChannel } from '@spur/ports';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { apiChannelRegistry } from '../src/channel-registry.ts';
import { type HttpApiEventV2, lambdaHandler, toRequest, toResult } from '../src/lambda-adapter.ts';
import { startLocalServer } from '../src/node-adapter.ts';
import { createInboundHandler } from '../src/wiring.ts';
import { captureLogger, offlineChannelClients, sign, T, testServer } from './fakes.ts';

const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(
    servers.splice(0).map((s) => new Promise<void>((resolve) => s.close(() => resolve()))),
  );
});

async function serve(options: Omit<Parameters<typeof startLocalServer>[0], 'port' | 'host'>) {
  // Port 0: other builders run tests at the same time, so never a fixed port.
  const server = await startLocalServer({ ...options, port: 0, host: '127.0.0.1' });
  servers.push(server);
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

const event = JSON.parse(
  readFileSync(new URL('./fixtures/apigw-v2-graphql.json', import.meta.url), 'utf8'),
) as HttpApiEventV2;

describe('AC12 REQ-API-010 REQ-ARC-005 local entry point', () => {
  it('REQ-API-010 GET /healthz returns 200', async () => {
    const base = await serve({ graphql: testServer().yoga });
    expect((await fetch(`${base}/healthz`)).status).toBe(200);
  });

  it('REQ-API-010 GET /readyz is 200 when Postgres answers and 503 when it does not', async () => {
    const { yoga, repo } = testServer();
    const base = await serve({ graphql: yoga });
    expect((await fetch(`${base}/readyz`)).status).toBe(200);
    repo.pingFails = true;
    const down = await fetch(`${base}/readyz`);
    expect(down.status).toBe(503);
    expect(await down.text()).not.toContain('password');
  });

  it('REQ-API-006 development serves GraphiQL; production does not', async () => {
    const dev = await serve({ graphql: testServer().yoga });
    const page = await fetch(`${dev}/graphql`, { headers: { accept: 'text/html' } });
    expect(page.status).toBe(200);
    expect(await page.text()).toMatch(/graphiql/i);
    const prod = await serve({ graphql: testServer({ production: true }).yoga });
    const none = await fetch(`${prod}/graphql`, { headers: { accept: 'text/html' } });
    expect(await none.text()).not.toMatch(/graphiql/i);
  });

  it('REQ-ARC-005 lambda answers an API Gateway v2 event with the same body as the local server', async () => {
    const { yoga } = testServer();
    const authorization = `Bearer ${await sign()}`;
    const base = await serve({ graphql: yoga });
    const local = await fetch(`${base}/graphql`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization, 'x-spur-tenant': 'acme' },
      body: Buffer.from(event.body ?? '', 'base64'),
    });
    const handler = lambdaHandler((request) => yoga.fetch(request));
    const result = await handler({ ...event, headers: { ...event.headers, authorization } });
    expect(result.statusCode).toBe(200);
    expect(result.isBase64Encoded).toBe(false);
    expect(JSON.parse(result.body).data.partners.edges.length).toBeGreaterThan(0);
    expect(result.body).toBe(await local.text());
  });

  it('REQ-ARC-005 the adapter carries method, path, query, cookies and a text body', async () => {
    const request = toRequest({
      rawPath: '/graphql',
      rawQueryString: 'a=1',
      cookies: ['x=1', 'y=2'],
      headers: { 'x-one': '1', skipped: undefined },
      body: '{"q":1}',
      requestContext: { http: { method: 'post' } },
    });
    expect(request.method).toBe('POST');
    expect(request.url).toBe('https://localhost/graphql?a=1');
    expect(request.headers.get('cookie')).toBe('x=1; y=2');
    expect(await request.text()).toBe('{"q":1}');
    const get = toRequest({
      rawPath: '/healthz',
      body: 'ignored',
      requestContext: { http: { method: 'GET' } },
    });
    expect(get.body).toBeNull();
    const result = await toResult(
      new Response('ok', {
        status: 201,
        headers: [
          ['set-cookie', 'a=1'],
          ['x-two', '2'],
        ],
      }),
    );
    expect(result).toEqual({
      statusCode: 201,
      headers: { 'x-two': '2', 'content-type': 'text/plain;charset=UTF-8' },
      cookies: ['a=1'],
      body: 'ok',
      isBase64Encoded: false,
    });
  });
});

describe('AC16 REQ-API-010 Q-052 POST /inbound/{tenant}/{channel} on the local server', () => {
  const CHANNEL = '01940000-0000-7000-8000-0000000000c1';
  const HMAC_KEY = 'hmac-key-for-the-local-api-test';
  const BODY = "UNA:+.? 'UNB+UNOC:3+SENDER+RECEIVER+261221:1000+1'";

  async function setup() {
    const adapters = createAdapters('memory', {});
    const channel: CompiledChannel = {
      id: CHANNEL,
      code: 'http-in',
      name: 'HTTP inbound',
      direction: 'in',
      type: 'http-in',
      settings: { auth: 'hmac' } as CompiledChannel['settings'],
      secretRef: `channel/${CHANNEL}`,
      timezone: 'UTC',
      archive: false,
    };
    await adapters.configSnapshots.publish(T.acme, {
      tenantId: T.acme,
      version: 0,
      checksum: 'x',
      builtAt: '2026-12-21T00:00:00.000Z',
      alertRules: [],
      webhooks: [],
      routes: [],
      translationRules: [],
      grammars: [],
      mappingBundles: [],
      codeLists: [],
      envelopeProfiles: [],
      partners: [],
      partnerGroups: [],
      channels: [channel],
    });
    await adapters.secrets.put(`channel/${CHANNEL}`, { hmacKey: HMAC_KEY });
    const puts = vi.spyOn(adapters.blobs, 'put');
    const base = await serve({
      graphql: testServer().yoga,
      inbound: createInboundHandler({
        adapters,
        channels: apiChannelRegistry({
          ...offlineChannelClients,
          clock: adapters.clock,
          localdir: false,
          destinations: { enforce: false, allowedNetworks: [] },
        }),
        log: captureLogger(),
        metrics: () => {},
      }),
    });
    const post = (signature: string) => {
      const ts = String(Math.floor(adapters.clock.now().getTime() / 1000));
      return fetch(`${base}/inbound/${T.acme}/${CHANNEL}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/edifact',
          'x-spur-timestamp': ts,
          'x-spur-signature':
            signature || hmacSignature(HMAC_KEY, ts, new TextEncoder().encode(BODY)),
        },
        body: BODY,
      });
    };
    return { adapters, post, puts };
  }

  it('REQ-API-010 a correctly signed request gets 202 with an artifact id that exists', async () => {
    const { adapters, post, puts } = await setup();
    const response = await post('');
    expect(response.status).toBe(202);
    const { artifactId } = (await response.json()) as { artifactId: string };
    expect(await adapters.tracking.getArtifact(T.acme, artifactId)).toMatchObject({
      id: artifactId,
    });
    expect(puts).toHaveBeenCalledTimes(1);
  });

  it('REQ-API-010 a bad signature gets 401, the handler response unchanged, and stores nothing', async () => {
    const { post, puts } = await setup();
    const response = await post(`sha256=${'0'.repeat(64)}`);
    expect(response.status).toBe(401);
    expect(response.headers.get('content-type')).toBe('application/json; charset=utf-8');
    expect(await response.json()).toMatchObject({ error: { code: 'CHANNEL_AUTH' } });
    expect(puts).not.toHaveBeenCalled();
  });
});
