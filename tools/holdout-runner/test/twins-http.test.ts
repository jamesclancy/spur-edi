import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { TestClock } from '@spur/adapters-local';
import { safeEqual, verifyHmac } from '@spur/channels';
import { startSimulatorService } from '@spur/partner-simulator/src/service.ts';
import { WebhookInbox } from '@spur/partner-simulator/src/webhook.ts';
import type { Artifact } from '@spur/ports';
import { describe, expect, it, onTestFinished } from 'vitest';
import { finalOutboundSymptoms, outboundSymptoms } from '../src/checks.ts';
import { localTargetFromEnv } from '../src/local/env.ts';
import { createLocalTarget, type LocalTargetOptions } from '../src/local/target.ts';
import type { TwinChannel } from '../src/local/twins/driver.ts';
import { httpTwinDrivers } from '../src/local/twins/http.ts';
import { createHttpInDriver } from '../src/local/twins/http-in.ts';
import {
  captureFileName,
  createHttpOutDriver,
  DEFAULT_HTTP_TWIN_URL,
  dispositionFileName,
} from '../src/local/twins/http-out.ts';
import { loadScenarios, UsageError } from '../src/manifest.ts';
import { runScenario } from '../src/runner.ts';
import { SetupError } from '../src/target.ts';
import { OUTPUT, SECRET_PAYLOAD, tempRoot, writeScenario } from './helpers.ts';

// WP-314d: the `http-in` and `http-out` twins, against an in-process stand-in for the API's
// inbound route (checking credentials as the WP-405 handler does) and the partner simulator's
// real capture area (WP-408b) on a random port.

const TENANT = '0b9c3a52-8f43-4a8e-9a39-6f9d0f1e2a01';
const IN_ID = '5d7d1c8e-2b1a-4f6e-8c11-0e3f2b6c9a10';
const API_KEY = 'holdout-api-key-7f3a9c';
const HMAC_KEY = 'holdout-hmac-key-2e8b4d';
const CSV = `HDR,${SECRET_PAYLOAD},20261221,ACME Buyer|Springfield\nLIN,1,WIDGET-9,4,12.50\n`;

interface Received {
  path: string;
  filename: string | null;
  contentType: string | undefined;
  headerNames: string[];
  body: Buffer;
}

async function listen(server: Server): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  onTestFinished(
    () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  );
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

async function readAll(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks);
}

/**
 * The API's `POST /inbound/{tenant}/{channel}` as WP-405 answers it: the API key compared in
 * constant time, or the Q-052 signature checked within 5 minutes of `nowMs`; `202` with an
 * artifact id, else `401`. `accepted` runs for each accepted file (the product's work).
 */
async function inboundStub(options: {
  auth: 'apiKey' | 'hmac';
  secret: string;
  nowMs?: () => number;
  accepted?: (r: Received) => Promise<void>;
}) {
  const received: Received[] = [];
  const server = createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? '/', 'http://api');
      const body = await readAll(req);
      if (req.method !== 'POST' || url.pathname !== `/inbound/${TENANT}/${IN_ID}`) {
        res.writeHead(404).end();
        return;
      }
      const headers = new Headers();
      for (const [k, v] of Object.entries(req.headers))
        if (typeof v === 'string') headers.set(k, v);
      const ok =
        options.auth === 'apiKey'
          ? safeEqual(headers.get('x-spur-api-key') ?? '', options.secret)
          : verifyHmac(headers, body, options.secret, options.nowMs?.() ?? Date.now()) === 'ok';
      if (!ok) {
        res.writeHead(401).end('{"error":{"code":"UNAUTHENTICATED"}}');
        return;
      }
      const r: Received = {
        path: url.pathname,
        filename: url.searchParams.get('filename'),
        contentType: req.headers['content-type'],
        headerNames: Object.keys(req.headers).sort(),
        body,
      };
      received.push(r);
      await options.accepted?.(r);
      res.writeHead(202, { 'content-type': 'application/json' }).end('{"artifactId":"a1"}');
    })();
  });
  return { base: await listen(server), received };
}

/** The partner simulator's service on a random port: its capture area is the HTTP twin. */
async function simulator(): Promise<string> {
  const s = await startSimulatorService({
    host: '127.0.0.1',
    port: 0,
    personas: [],
    webhooks: new WebhookInbox(),
    context: () => {
      throw new Error('no persona runs here');
    },
  });
  onTestFinished(() => s.close());
  return `http://127.0.0.1:${s.port}`;
}

/** What the product's `http-out` adapter sends: the file to the channel's URL. */
async function deliver(
  url: string,
  body: string,
  headers: Record<string, string> = {},
  method = 'POST',
) {
  const response = await fetch(url, { method, headers, body });
  expect(response.status).toBe(200);
}

const inChannel = (settings: Record<string, unknown>): TwinChannel => ({
  id: IN_ID,
  code: 'orders-in',
  direction: 'in',
  type: 'http-in',
  settings,
});
const outChannel = (url: string, code = 'confirm-out'): TwinChannel => ({
  id: 'c-out',
  code,
  direction: 'out',
  type: 'http-out',
  settings: { url, method: 'POST' },
});

/** A twin failure names the channel code and the step: never a secret, URL or payload. */
async function failure(promise: Promise<unknown>): Promise<string> {
  const error = await promise.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(SetupError);
  const message = (error as Error).message;
  for (const leak of [API_KEY, HMAC_KEY, SECRET_PAYLOAD, '127.0.0.1', '/capture/', 'sha256=']) {
    expect(message).not.toContain(leak);
  }
  return message;
}

describe('WP-314d http-in twin', () => {
  it('REQ-CH-008 AC1 a drop posts the bytes to the inbound route of the scenario tenant with the channel API key and the file name', async () => {
    const api = await inboundStub({ auth: 'apiKey', secret: API_KEY });
    const driver = createHttpInDriver({ tenantId: TENANT, apiBase: `${api.base}/ignored` });
    const channel = inChannel({ auth: 'apiKey' });
    await driver.prepare(channel, { apiKey: API_KEY });
    await driver.drop(channel, { apiKey: API_KEY }, 'orders.csv', Buffer.from(CSV));
    expect(api.received).toHaveLength(1);
    expect(api.received[0]).toMatchObject({
      path: `/inbound/${TENANT}/${IN_ID}`,
      filename: 'orders.csv',
      contentType: 'application/octet-stream',
    });
    expect(String(api.received[0]?.body)).toBe(CSV);
    expect(api.received[0]?.headerNames).not.toContain('x-spur-signature');
    // The route is the tenant's own: no other scenario can share it.
    expect(driver.claimKey(channel)).toBe(`http-in:${TENANT}/${IN_ID}`);
    expect(await failure(driver.list(channel, {}))).toBe(
      'channel orders-in: http-in is not an outbound type',
    );
  });

  it('REQ-SEC-006 AC2 an HMAC drop carries a fresh signature over timestamp and raw body that the route accepts within its 5-minute window', async () => {
    const runner = new TestClock(new Date('2026-12-24T10:00:00Z'));
    // The API's clock runs 4 minutes 50 seconds ahead of the runner's: still inside the window.
    const api = await inboundStub({
      auth: 'hmac',
      secret: HMAC_KEY,
      nowMs: () => runner.now().getTime() + 290_000,
    });
    const driver = createHttpInDriver({ tenantId: TENANT, apiBase: api.base }, { clock: runner });
    const channel = inChannel({ auth: 'hmac', allowedContentTypes: ['text/csv'] });
    await driver.drop(channel, { hmacKey: HMAC_KEY }, 'orders.csv', Buffer.from(CSV));
    expect(api.received[0]?.headerNames).toEqual(
      expect.arrayContaining(['x-spur-signature', 'x-spur-timestamp']),
    );
    expect(api.received[0]?.headerNames).not.toContain('x-spur-api-key');
    // SPEC-Q-490: the channel's first accepted content type.
    expect(api.received[0]?.contentType).toBe('text/csv');
    // A second drop later is signed again, with the clock's new time.
    runner.advance(600_000);
    await expect(
      driver.drop(channel, { hmacKey: HMAC_KEY }, 'b.csv', Buffer.from(CSV)),
    ).resolves.toBeUndefined();
    expect(api.received).toHaveLength(2);
  });

  it('REQ-SEC-006 AC3 AC5 a drop answered 401 fails with the channel and the status only; a missing secret fails setup', async () => {
    const api = await inboundStub({ auth: 'hmac', secret: HMAC_KEY });
    const driver = createHttpInDriver({ tenantId: TENANT, apiBase: api.base });
    const channel = inChannel({ auth: 'hmac' });
    expect(
      await failure(driver.drop(channel, { hmacKey: API_KEY }, 'orders.csv', Buffer.from(CSV))),
    ).toBe('http-in drop on channel orders-in answered 401');
    expect(await failure(driver.prepare(channel, { apiKey: API_KEY }))).toBe(
      'channel orders-in: the manifest has no secret for the twin',
    );
    expect(await failure(driver.prepare(inChannel({ auth: 'basic' }), {}))).toBe(
      'channel orders-in: the http-in twin settings are invalid',
    );
    const down = createHttpInDriver({ tenantId: TENANT, apiBase: 'http://127.0.0.1:1' });
    expect(
      await failure(down.drop(channel, { hmacKey: HMAC_KEY }, 'orders.csv', Buffer.from(CSV))),
    ).toBe('channel orders-in: the http-in route could not be reached');
    const noApi = createHttpInDriver({ tenantId: TENANT });
    expect(await failure(noApi.prepare(channel, { hmacKey: HMAC_KEY }))).toBe(
      'channel orders-in: the stack has no API route',
    );
  });
});

describe('WP-314d http-out twin', () => {
  it('REQ-CH-009 AC1 lists the captures on the channel path oldest first, named by query, Content-Disposition or position, bodies unchanged; clean empties the path', async () => {
    const twin = await simulator();
    const driver = createHttpOutDriver({ twinUrl: twin });
    const channel = outChannel(`${twin}/capture/flatfile/confirm`);
    await driver.prepare(channel, {});
    const binary = Buffer.from([0, 255, 13, 10, 128]);
    await deliver(`${twin}/capture/flatfile/confirm?filename=first.json`, OUTPUT);
    await deliver(`${twin}/capture/flatfile/confirm`, OUTPUT, {
      'content-disposition': 'attachment; filename="second.json"',
    });
    await fetch(`${twin}/capture/flatfile/confirm`, { method: 'PUT', body: binary });
    const files = await driver.list(channel, {});
    expect(files.map((f) => f.name)).toEqual(['first.json', 'second.json', '3']);
    expect(String(files[0]?.bytes)).toBe(OUTPUT);
    expect(Buffer.from(files[2]?.bytes ?? []).equals(binary)).toBe(true);
    expect(driver.claimKey(channel)).toBe(`http-out:${twin}/capture/flatfile/confirm`);

    await driver.clean(channel, {});
    expect(await driver.list(channel, {})).toEqual([]);
  });

  it('WP-314d the file name rule: query filename, then Content-Disposition (filename* first), then the position', () => {
    expect(captureFileName({ query: 'filename=a.json&x=1', headers: {} }, 4)).toBe('a.json');
    expect(
      captureFileName(
        { query: 'filename=', headers: { 'content-disposition': 'attachment; filename=b.json' } },
        4,
      ),
    ).toBe('b.json');
    expect(captureFileName({ query: '', headers: {} }, 4)).toBe('4');
    expect(dispositionFileName(`attachment; filename="a \\"q\\".json"`)).toBe('a "q".json');
    expect(
      dispositionFileName(`attachment; filename="plain.json"; filename*=UTF-8''%C3%A9t%C3%A9.json`),
    ).toBe('été.json');
    expect(dispositionFileName(`attachment; filename*=UTF-8''%E0%A4%A; filename=x.json`)).toBe(
      'x.json',
    );
    expect(dispositionFileName('attachment')).toBeUndefined();
    expect(dispositionFileName(undefined)).toBeUndefined();
  });

  it('REQ-CH-009 AC4 a file posted twice fails "No unexpected files"; captures of another path are never read', async () => {
    const twin = await simulator();
    const driver = createHttpOutDriver({ twinUrl: twin });
    const channel = outChannel(`${twin}/capture/a`);
    // Another scenario's paths: a sibling sharing the prefix, a child and an unrelated one.
    for (const path of ['/capture/ab', '/capture/a/child', '/capture/b']) {
      await deliver(`${twin}${path}?filename=order.json`, SECRET_PAYLOAD);
    }
    await driver.prepare(channel, {});
    expect(await driver.list(channel, {})).toEqual([]);

    await deliver(`${twin}/capture/a?filename=order.json`, OUTPUT);
    await deliver(`${twin}/capture/a?filename=order.json`, OUTPUT);
    const files = await driver.list(channel, {});
    expect(files.map((f) => f.name)).toEqual(['order.json', 'order.json']);
    const m = {
      expect: {
        outbound: [
          { channel: 'out', name: '*.json', file: 'e', compare: 'byte' as const, ignore: [] },
        ],
      },
    };
    const outbound = new Map([['out', files]]);
    const matched = outboundSymptoms(m as never, outbound, [Buffer.from(OUTPUT)]);
    expect(matched.symptoms).toEqual([]);
    expect(finalOutboundSymptoms(m as never, outbound, matched.used)).toEqual([
      'expected outbound file 1 on channel out delivered more than once',
    ]);
  });

  it('WP-314d a url off the twin fails setup; a twin that is down or not empty fails with the channel code only', async () => {
    const twin = await simulator();
    const driver = createHttpOutDriver({ twinUrl: twin });
    for (const url of [
      `${twin}/webhooks/flatfile`,
      'http://partner.example/capture/a',
      `${twin.replace('127.0.0.1', 'localhost')}/capture/a`,
      'not a url',
    ]) {
      expect(await failure(driver.prepare(outChannel(url), {}))).toBe(
        'channel confirm-out: url is not on the HTTP twin',
      );
    }
    expect(() => driver.claimKey(outChannel(`${twin}/elsewhere`))).toThrow(
      'url is not on the HTTP twin',
    );
    expect(
      await failure(driver.prepare({ ...outChannel(''), settings: { method: 'POST' } }, {})),
    ).toBe('channel confirm-out: the http-out twin settings are invalid');

    await deliver(`${twin}/capture/left-over`, OUTPUT);
    expect(await failure(driver.prepare(outChannel(`${twin}/capture/left-over`), {}))).toBe(
      'channel confirm-out: the twin location is not empty',
    );
    expect(
      await failure(driver.drop(outChannel(`${twin}/capture/x`), {}, 'a', Buffer.from(''))),
    ).toBe('channel confirm-out: http-out is not an inbound type');

    const down = createHttpOutDriver({ twinUrl: 'http://127.0.0.1:1' });
    expect(await failure(down.prepare(outChannel('http://127.0.0.1:1/capture/a'), {}))).toBe(
      'channel confirm-out: the HTTP twin could not be reached',
    );
    const wrong = createHttpOutDriver({
      twinUrl: twin,
      fetch: async () => new Response('nope', { status: 500 }),
    });
    expect(await failure(wrong.list(outChannel(`${twin}/capture/a`), {}))).toBe(
      'channel confirm-out: the HTTP twin failed to list',
    );
    const garbled = createHttpOutDriver({
      twinUrl: twin,
      fetch: async () => Response.json({ items: [] }),
    });
    expect(await failure(garbled.list(outChannel(`${twin}/capture/a`), {}))).toBe(
      'channel confirm-out: the HTTP twin failed to list',
    );
  });

  it('WP-314d a twin URL with a base path puts the capture area and read-back API under it', async () => {
    const calls: string[] = [];
    const driver = createHttpOutDriver({
      twinUrl: 'http://twin.test:4980/sim/',
      fetch: async (url) => {
        calls.push(url);
        return Response.json({ captures: [] });
      },
    });
    await driver.prepare(outChannel('http://twin.test:4980/sim/capture/x'), {});
    expect(calls).toEqual(['http://twin.test:4980/sim/_captures?path=%2Fsim%2Fcapture%2Fx']);
    expect(await failure(driver.prepare(outChannel('http://twin.test:4980/capture/x'), {}))).toBe(
      'channel confirm-out: url is not on the HTTP twin',
    );
  });
});

describe('WP-314d runner on the http twins', () => {
  /** A fake GraphQL API for the local target: one http-in and one http-out channel. */
  function targetOptions(
    apiBase: string,
    twin: string,
    secrets: { auth: 'apiKey' | 'hmac' },
    outPath = '/capture/flatfile/confirm',
  ) {
    const graphql: Record<string, () => unknown> = {
      HoldoutUpload: () => ({
        createUpload: { uploadKey: 'k', url: 'http://blobs.test/put', headers: {} },
      }),
      HoldoutPreview: () => ({ previewConfigImport: { diffHash: 'h' } }),
      HoldoutApply: () => ({ applyConfigImport: { run: { id: 'r', status: 'OK' }, errors: [] } }),
      HoldoutChannels: () => ({
        channels: [
          { ...inChannel({ auth: secrets.auth }), direction: 'IN' },
          { ...outChannel(`${twin}${outPath}`, 'out'), direction: 'OUT' },
        ],
      }),
      HoldoutSecret: () => ({ setChannelSecret: { errors: [] } }),
    };
    const fetchFn = async (url: string, init?: RequestInit): Promise<Response> => {
      if (url === 'http://blobs.test/put') return new Response(null, { status: 200 });
      // The shared API's origin is `http://api.test`: its inbound route is the stub's.
      if (url.startsWith('http://api.test/inbound/')) {
        return fetch(url.replace('http://api.test', apiBase), init);
      }
      if (url === 'http://api.test/graphql') {
        const { query } = JSON.parse(String(init?.body)) as { query: string };
        const op = /(?:query|mutation)\s+(\w+)/.exec(query)?.[1] ?? '';
        return Response.json({ data: graphql[op]?.() });
      }
      return fetch(url, init);
    };
    const options: LocalTargetOptions = {
      apiUrl: 'http://api.test/graphql',
      fetch: fetchFn,
      createTenant: async () => ({ tenantId: TENANT, key: 'spur_key' }),
      startWorker: async () => ({
        stop: async () => {},
        artifacts: async (): Promise<Artifact[]> => [],
      }),
      twins: httpTwinDrivers({ twinUrl: twin, fetch: fetchFn }),
    };
    return options;
  }

  async function run(options: {
    auth: 'apiKey' | 'hmac';
    secret: string;
    times: number;
    /** The simulator to use; a new one by default. */
    twin?: string;
    /** The `http-out` channel's path on the twin. */
    outPath?: string;
    /** Runs after the confirmation is delivered, before the scenario reads it. */
    afterDelivery?: () => Promise<void>;
  }) {
    const twin = options.twin ?? (await simulator());
    const outPath = options.outPath ?? '/capture/flatfile/confirm';
    const api = await inboundStub({
      auth: options.auth,
      secret: options.auth === 'apiKey' ? API_KEY : HMAC_KEY,
      // The product's answer: the JSON confirmation by webhook, as many times as asked.
      accepted: async () => {
        for (let i = 0; i < options.times; i++) {
          await deliver(`${twin}${outPath}?filename=confirm.json`, OUTPUT);
        }
        await options.afterDelivery?.();
      },
    });
    const target = createLocalTarget(targetOptions(api.base, twin, options, outPath));
    const root = await tempRoot();
    const field = options.auth === 'apiKey' ? 'apiKey' : 'hmacKey';
    await writeScenario(
      root,
      'flatfile-http',
      {
        set: 'B',
        description: 'Synthetic: a CSV order posted to http-in is confirmed as JSON by webhook.',
        secrets: { 'orders-in': { [field]: options.secret } },
        inbound: [{ channel: 'orders-in', file: 'inbound/orders.csv' }],
        expect: {
          outbound: [
            {
              channel: 'out',
              name: 'confirm.json',
              file: 'expected/order.json',
              compare: 'semantic',
            },
          ],
        },
      },
      { 'inbound/orders.csv': CSV },
    );
    const [scenario] = await loadScenarios(root);
    const result = await runScenario(target, scenario as never, { pollMs: 10 });
    await target.close();
    return { result, api, twin };
  }

  /** Nothing of a secret, a signature, a header value, the twin's address or a body (AC5). */
  const expectClean = (text: string) => {
    for (const leak of [API_KEY, HMAC_KEY, 'sha256=', SECRET_PAYLOAD, '127.0.0.1', '/capture/']) {
      expect(text).not.toContain(leak);
    }
  };

  it('REQ-CH-008 REQ-CH-009 AC1 AC2 a CSV posted to http-in with API key or HMAC auth and confirmed as JSON on http-out passes; the capture is cleaned afterwards', async () => {
    for (const auth of ['apiKey', 'hmac'] as const) {
      const { result, api, twin } = await run({
        auth,
        secret: auth === 'apiKey' ? API_KEY : HMAC_KEY,
        times: 1,
      });
      expect(result).toMatchObject({ passed: true, symptoms: [] });
      expect(api.received.map((r) => r.filename)).toEqual(['orders.csv']);
      expectClean(JSON.stringify(result));
      const left = await fetch(`${twin}/_captures?prefix=/capture/`);
      expect(((await left.json()) as { captures: unknown[] }).captures).toEqual([]);
    }
  });

  it('REQ-SEC-006 AC3 AC5 a wrong secret in the manifest fails the scenario with the drop symptom and the status, never the key', async () => {
    const { result, api } = await run({
      auth: 'apiKey',
      secret: 'wrong-key-in-manifest',
      times: 1,
    });
    expect(result.passed).toBe(false);
    expect(result.symptoms).toEqual([
      'dropping an inbound file failed: http-in drop on channel orders-in answered 401',
    ]);
    expect(api.received).toEqual([]);
    expectClean(JSON.stringify(result));
    expect(JSON.stringify(result)).not.toContain('wrong-key-in-manifest');
  });

  it('REQ-CH-009 AC4 AC5 a confirmation posted twice fails "No unexpected files"', async () => {
    const { result } = await run({ auth: 'hmac', secret: HMAC_KEY, times: 2 });
    expect(result.passed).toBe(false);
    expect(result.symptoms).toEqual([
      'expected outbound file 1 on channel out delivered more than once',
    ]);
    expectClean(JSON.stringify(result));
  });
  it('WP-408d AC3 AC4 REQ-CH-009 a scenario on /capture/a ending does not remove the captures of one running on /capture/ab, which still passes', async () => {
    const twin = await simulator();
    let first: Awaited<ReturnType<typeof run>> | undefined;
    // The second scenario's confirmation is on the twin when the first runs and ends (and cleans).
    const second = await run({
      auth: 'apiKey',
      secret: API_KEY,
      times: 1,
      twin,
      outPath: '/capture/ab',
      afterDelivery: async () => {
        first = await run({
          auth: 'hmac',
          secret: HMAC_KEY,
          times: 1,
          twin,
          outPath: '/capture/a',
        });
      },
    });
    expect(first?.result).toMatchObject({ passed: true, symptoms: [] });
    expect(second.result).toMatchObject({ passed: true, symptoms: [] });
    for (const result of [first?.result, second.result]) expectClean(JSON.stringify(result));
    // Both scenarios cleaned their own path once they ended.
    const left = await fetch(`${twin}/_captures?prefix=/capture/`);
    expect(((await left.json()) as { captures: unknown[] }).captures).toEqual([]);
  });
});

describe('WP-314d runner environment', () => {
  const env = { SPUR_DATABASE_URL: 'postgres://u:p@localhost:1/db', SPUR_RUNTIME: 'local' };

  it('WP-314d SPUR_HOLDOUT_HTTP_TWIN_URL defaults to the compose simulator and is validated at start', async () => {
    const base = { ...env, SPUR_AS2_STUB_DIR: await tempRoot() };
    expect(DEFAULT_HTTP_TWIN_URL).toBe('http://127.0.0.1:4980');
    await (await localTargetFromEnv('local', base)).close();
    await (
      await localTargetFromEnv('local', {
        ...base,
        SPUR_HOLDOUT_HTTP_TWIN_URL: 'http://partner-simulator:4980',
      })
    ).close();
    await (
      await localTargetFromEnv('local', {
        ...base,
        SPUR_HOLDOUT_HTTP_TWIN_URL: 'https://twin.example',
      })
    ).close();
    for (const bad of [
      'not a url',
      'ftp://127.0.0.1:4980',
      'http://user:pw@127.0.0.1:4980',
      'http://127.0.0.1:4980/?x=1',
      // Plain http only to a local endpoint (as for the mail twins, Q-495).
      'http://partner.example:4980',
    ]) {
      const error = await localTargetFromEnv('local', {
        ...base,
        SPUR_HOLDOUT_HTTP_TWIN_URL: bad,
      }).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(UsageError);
      expect((error as Error).message).toContain('SPUR_HOLDOUT_HTTP_TWIN_URL');
      expect((error as Error).message).not.toContain('pw@');
    }
  });

  it('WP-314d the http drivers are registered for http-in and http-out', () => {
    expect(Object.keys(httpTwinDrivers({ twinUrl: DEFAULT_HTTP_TWIN_URL })).sort()).toEqual([
      'http-in',
      'http-out',
    ]);
  });
});
