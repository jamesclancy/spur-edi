import {
  createMemoryTrackingStore,
  MemoryBlobStore,
  MemoryConfigSnapshots,
  SystemClock,
} from '@spur/adapters-local';
import { createHttpInHandler } from '@spur/channels';
import { createReferenceSink, createStaticSecretStore } from '@spur/channels/testing';
import { startSimulatorService } from '@spur/partner-simulator/src/service.ts';
import { WebhookInbox } from '@spur/partner-simulator/src/webhook.ts';
import type { Artifact, CompiledChannel, CompiledConfig } from '@spur/ports';
import { describe, expect, it, onTestFinished } from 'vitest';
import { httpMismatch } from '../src/checks.ts';
import { unsupported } from '../src/features.ts';
import { createLocalTarget, type LocalTargetOptions } from '../src/local/target.ts';
import { httpTwinDrivers } from '../src/local/twins/http.ts';
import { createHttpInDriver } from '../src/local/twins/http-in.ts';
import { loadScenarios, type Scenario } from '../src/manifest.ts';
import { buildReport, formatReport } from '../src/report.ts';
import { runScenario, type ScenarioResult } from '../src/runner.ts';
import type { Session, Target } from '../src/target.ts';
import { OUTPUT, SECRET_PAYLOAD, tempRoot, v2, writeScenario } from './helpers.ts';

// WP-314i: the `http` options of a drop step on `http-in`, the drop's answer for `capture`, and
// `expect.outbound[].http` on `http-out` (CR-037 sections 7 and 8). The inbound route is the
// product's own WP-405 handler, in process, on memory stores; the `http-out` twin is the partner
// simulator's capture area on a random port.

const TENANT = '0b9c3a52-8f43-4a8e-9a39-6f9d0f1e2a01';
const IN_ID = '5d7d1c8e-2b1a-4f6e-8c11-0e3f2b6c9a10';
const OUT_ID = '7e1f0a3b-4c5d-4e6f-8a9b-0c1d2e3f4a5b';
const API_KEY = 'holdout-api-key-7f3a9c';
const HMAC_KEY = 'holdout-hmac-key-2e8b4d';
const IDEMPOTENCY_KEY = 'idem-key-value-31c9';
const PARTNER_TOKEN = 'partner-token-value-8d2e';
const ORDERS = `HDR,${SECRET_PAYLOAD},20261221\nLIN,1,WIDGET-9,4,12.50\n`;
const OTHER = `HDR,${SECRET_PAYLOAD},20261222\nLIN,1,WIDGET-9,5,12.50\n`;

/** What the product does after a file was received: here, posts to the http-out twin. */
type Product = () => Promise<void>;

/** The product's `POST /inbound/{tenant}/{channel}` (WP-405) on memory stores. */
async function inboundRoute(settings: Record<string, unknown>, product: Product = async () => {}) {
  const clock = new SystemClock();
  const tracking = createMemoryTrackingStore({ clock });
  const blobs = new MemoryBlobStore({ clock });
  const snapshots = new MemoryConfigSnapshots();
  const channel: CompiledChannel = {
    id: IN_ID,
    code: 'orders-in',
    name: 'Orders in',
    direction: 'in',
    type: 'http-in',
    settings: settings as CompiledChannel['settings'],
    secretRef: `channel/${IN_ID}`,
    timezone: 'UTC',
    archive: false,
  };
  const config: CompiledConfig = {
    tenantId: TENANT,
    version: 0,
    checksum: 'x',
    builtAt: '2026-12-25T00:00:00.000Z',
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
  };
  await snapshots.publish(TENANT, config);
  const reference = createReferenceSink({ blobs, tracking, clock });
  const sink = {
    async receive(...args: Parameters<typeof reference.receive>) {
      const done = await reference.receive(...args);
      await product();
      return done;
    },
  };
  const secrets = createStaticSecretStore({
    [`channel/${IN_ID}`]: { apiKey: API_KEY, hmacKey: HMAC_KEY },
  });
  const handler = createHttpInHandler({ config: snapshots, secrets, sink, tracking, blobs, clock });
  /** The artifacts the route created, as the worker reads them once processed. */
  const artifacts = async (): Promise<Artifact[]> => {
    const out: Artifact[] = [];
    for (const r of reference.received) {
      const a = await tracking.getArtifact(TENANT, r.artifactId);
      if (a !== null) out.push({ ...a, status: 'ok' });
    }
    return out;
  };
  return { handler, received: reference.received, artifacts };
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

/** A local target on a fake GraphQL API with one http-in and one http-out channel. */
async function target(
  inSettings: Record<string, unknown>,
  options: { product?: (twin: string) => Product } = {},
) {
  const twin = await simulator();
  const route = await inboundRoute(inSettings, options.product?.(twin));
  const graphql: Record<string, () => unknown> = {
    HoldoutUpload: () => ({
      createUpload: { uploadKey: 'k', url: 'http://blobs.test/put', headers: {} },
    }),
    HoldoutPreview: () => ({ previewConfigImport: { diffHash: 'h' } }),
    HoldoutApply: () => ({ applyConfigImport: { run: { id: 'r', status: 'OK' }, errors: [] } }),
    HoldoutChannels: () => ({
      channels: [
        { id: IN_ID, code: 'orders-in', direction: 'IN', type: 'http-in', settings: inSettings },
        {
          id: OUT_ID,
          code: 'out',
          direction: 'OUT',
          type: 'http-out',
          settings: { url: `${twin}/capture/flatfile/confirm`, method: 'PUT' },
        },
      ],
    }),
    HoldoutSecret: () => ({ setChannelSecret: { errors: [] } }),
  };
  const fetchFn = async (url: string, init?: RequestInit): Promise<Response> => {
    if (url === 'http://blobs.test/put') return new Response(null, { status: 200 });
    if (url.startsWith('http://api.test/inbound/')) return route.handler(new Request(url, init));
    if (url === 'http://api.test/graphql') {
      const { query } = JSON.parse(String(init?.body)) as { query: string };
      const op = /(?:query|mutation)\s+(\w+)/.exec(query)?.[1] ?? '';
      return Response.json({ data: graphql[op]?.() });
    }
    return fetch(url, init);
  };
  const local: LocalTargetOptions = {
    apiUrl: 'http://api.test/graphql',
    fetch: fetchFn,
    createTenant: async () => ({ tenantId: TENANT, key: 'spur_key' }),
    startWorker: async () => ({ stop: async () => {}, artifacts: route.artifacts }),
    twins: httpTwinDrivers({ twinUrl: twin, fetch: fetchFn }),
  };
  return { target: createLocalTarget(local), route };
}

/** Header values, keys, signatures and bodies a report must never hold (AC6). */
const LEAKS = [
  API_KEY,
  HMAC_KEY,
  IDEMPOTENCY_KEY,
  PARTNER_TOKEN,
  SECRET_PAYLOAD,
  'sha256=',
  'application/xml',
  '127.0.0.1',
];
const reports: string[] = [];

/** Runs one format 2 scenario on `t`; keeps its report lines for the AC6 check. */
async function run(t: Target, over: Record<string, unknown>, files: Record<string, string> = {}) {
  const root = await tempRoot();
  await writeScenario(
    root,
    'http-steps',
    v2({
      set: 'B',
      description: 'Synthetic: http-in drops with chosen credentials and headers.',
      secrets: { 'orders-in': { apiKey: API_KEY, hmacKey: HMAC_KEY } },
      expect: {},
      ...over,
    }),
    { 'inbound/orders.csv': ORDERS, 'inbound/other.csv': OTHER, ...files },
  );
  const [scenario] = await loadScenarios(root);
  const result = await runScenario(t, scenario as never, { pollMs: 10 });
  await t.close();
  const text = `${JSON.stringify(result)}\n${formatReport(buildReport([result], 'local'))}`;
  reports.push(text);
  return { result, text };
}

const drop = (http: Record<string, unknown> = {}, file = 'inbound/orders.csv', id?: string) => ({
  do: 'drop',
  ...(id === undefined ? {} : { id }),
  channel: 'orders-in',
  file,
  http,
});
const noArtifact = { artifacts: [{ match: { kind: 'file' }, count: 0 }] };
const passed = (result: ScenarioResult) =>
  expect(result).toMatchObject({ passed: true, symptoms: [] });

describe('WP-314i http-in drop options', () => {
  it('REQ-CH-008 REQ-SEC-006 AC1 auth none and auth wrong answered 401 pass and create no artifact, with an API key and with HMAC', async () => {
    for (const auth of ['apiKey', 'hmac'] as const) {
      const { target: t, route } = await target({ auth });
      const { result } = await run(t, {
        steps: [
          drop({ auth: 'none', expectStatus: 401 }),
          drop({ auth: 'wrong', expectStatus: 401 }),
        ],
        expect: noArtifact,
      });
      passed(result);
      expect(route.received).toEqual([]);
    }
  });

  it('REQ-CH-008 AC1 a refused drop without expectStatus fails the step with both statuses; auth secret passes', async () => {
    const refused = await target({ auth: 'hmac' });
    const { result } = await run(refused.target, { steps: [drop({ auth: 'wrong' })] });
    expect(result).toMatchObject({
      passed: false,
      step: 1,
      symptoms: ['step 1 (drop): http-in answered 401, expected 202'],
    });
    const accepted = await target({ auth: 'hmac' });
    passed(
      (
        await run(accepted.target, {
          steps: [drop({ auth: 'secret' })],
          expect: { artifacts: [{ match: { filename: 'orders.csv' }, count: 1 }] },
        })
      ).result,
    );
  });

  it('REQ-CH-008 AC2 a repeat with the same idempotencyKey and body has the same artifactId and creates one artifact; another body is answered 409', async () => {
    const { target: t, route } = await target({ auth: 'apiKey' });
    const { result } = await run(t, {
      steps: [
        drop({ idempotencyKey: IDEMPOTENCY_KEY }, 'inbound/orders.csv', 'first'),
        drop({ idempotencyKey: IDEMPOTENCY_KEY, sameArtifactAs: 'first' }),
        drop({ idempotencyKey: IDEMPOTENCY_KEY, expectStatus: 409 }, 'inbound/other.csv'),
      ],
      expect: { artifacts: [{ match: { kind: 'file' }, count: 1 }] },
    });
    passed(result);
    expect(route.received).toHaveLength(1);
  });

  it('REQ-CH-008 AC2 sameArtifactAs fails when the answer names another artifact', async () => {
    const { target: t } = await target({ auth: 'apiKey' });
    const { result } = await run(t, {
      steps: [drop({}, 'inbound/orders.csv', 'first'), drop({ sameArtifactAs: 'first' })],
    });
    expect(result).toMatchObject({
      passed: false,
      step: 2,
      symptoms: ["step 2 (drop): the answer's artifactId differs from that of drop step first"],
    });
  });

  it('REQ-CH-008 AC3 a Content-Type the channel does not allow, answered 415, passes; the channel default content type is accepted', async () => {
    const { target: t, route } = await target({
      auth: 'apiKey',
      allowedContentTypes: ['text/csv'],
    });
    const { result } = await run(t, {
      steps: [
        drop({ headers: { 'Content-Type': 'application/xml' }, expectStatus: 415 }),
        drop({}),
      ],
      expect: { artifacts: [{ match: { kind: 'file' }, count: 1 }] },
    });
    passed(result);
    expect(route.received).toHaveLength(1);
  });

  it('REQ-CH-008 http options on a channel that is not http-in fail the drop step', async () => {
    const { target: t } = await target({ auth: 'apiKey' });
    const { result } = await run(t, {
      steps: [{ do: 'drop', channel: 'out', file: 'inbound/orders.csv', http: {} }],
    });
    expect(result.symptoms).toEqual([
      'step 1 (drop): dropping the file failed: channel out: http applies to http-in channels only',
    ]);
  });

  it('REQ-SEC-006 AC1 the driver sends no credentials for auth none and a key or signature that cannot match for auth wrong, plus the given headers and Idempotency-Key', async () => {
    const sent: Headers[] = [];
    const fetchFn = async (_url: string, init?: RequestInit) => {
      sent.push(new Headers(init?.headers));
      return new Response('{"error":{"code":"CHANNEL_AUTH"}}', { status: 401 });
    };
    for (const auth of ['apiKey', 'hmac'] as const) {
      const driver = createHttpInDriver(
        { scenario: 's', tenantId: TENANT, apiBase: 'http://api.test' },
        { fetch: fetchFn },
      );
      const channel = {
        id: IN_ID,
        code: 'orders-in',
        direction: 'in' as const,
        type: 'http-in',
        settings: { auth },
      };
      const secrets = { apiKey: API_KEY, hmacKey: HMAC_KEY };
      const bytes = Buffer.from(ORDERS);
      expect(
        await driver.send?.(channel, secrets, 'a.csv', bytes, {
          auth: 'none',
          headers: { 'X-Trace': 't1' },
          idempotencyKey: IDEMPOTENCY_KEY,
        }),
      ).toEqual({ status: 401, artifactId: undefined });
      await driver.send?.(channel, secrets, 'a.csv', bytes, { auth: 'wrong' });
      const [none, wrong] = sent.splice(0) as [Headers, Headers];
      expect(none.get('x-spur-api-key')).toBeNull();
      expect(none.get('x-spur-signature')).toBeNull();
      expect(none.get('x-trace')).toBe('t1');
      expect(none.get('idempotency-key')).toBe(IDEMPOTENCY_KEY);
      if (auth === 'apiKey') {
        expect(wrong.get('x-spur-api-key')).not.toBe(API_KEY);
        expect(wrong.get('x-spur-api-key')).toBeTruthy();
      } else {
        expect(wrong.get('x-spur-signature')).toMatch(/^sha256=/);
        expect(wrong.get('x-spur-timestamp')).toBeTruthy();
      }
    }
  });
});

describe('WP-314i http-out request checks', () => {
  /** The product's http-out delivery: a PUT with an extra header, as the channel says. */
  const product = (twin: string) => async () => {
    const response = await fetch(`${twin}/capture/flatfile/confirm?filename=confirm.json`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json', 'X-Partner-Token': PARTNER_TOKEN },
      body: OUTPUT,
    });
    expect(response.status).toBe(200);
  };
  const confirm = (http: Record<string, unknown>) => ({
    outbound: [
      {
        channel: 'out',
        name: 'confirm.json',
        file: 'expected/order.json',
        compare: 'semantic',
        http,
      },
    ],
  });

  it('REQ-CH-009 AC4 an entry naming PUT and the extra header (any case) passes; one naming POST fails', async () => {
    const ok = await target({ auth: 'apiKey' }, { product });
    passed(
      (
        await run(ok.target, {
          steps: [drop()],
          expect: confirm({ method: 'PUT', headers: { 'x-partner-TOKEN': 'partner-token-*' } }),
        })
      ).result,
    );
    const post = await target({ auth: 'apiKey' }, { product });
    const { result } = await run(post.target, {
      steps: [drop()],
      expect: confirm({ method: 'POST', headers: { 'X-Partner-Token': '*' } }),
    });
    expect(result.passed).toBe(false);
    expect(result.symptoms).toContain(
      'expected outbound file 1 on channel out was sent with method PUT, expected POST within 2 s',
    );
  });

  it('REQ-CH-009 AC4 AC6 a header that is missing or does not match is named, never its value', async () => {
    const missing = await target({ auth: 'apiKey' }, { product });
    const a = await run(missing.target, {
      steps: [drop()],
      expect: confirm({ headers: { 'X-Other': '*' } }),
    });
    expect(a.result.symptoms).toContain(
      'expected outbound file 1 on channel out was sent without header x-other within 2 s',
    );
    const differs = await target({ auth: 'apiKey' }, { product });
    const b = await run(differs.target, {
      steps: [drop()],
      expect: confirm({ headers: { 'X-Partner-Token': 'nope-*' } }),
    });
    expect(b.result.symptoms).toContain(
      'expected outbound file 1 on channel out was sent with header x-partner-token not matching within 2 s',
    );
  });

  it('REQ-CH-009 AC4 a file that came from no http request fails an http check', () => {
    expect(httpMismatch({ name: 'a', bytes: new Uint8Array() }, { method: 'PUT' })).toBe(
      'was not captured from an http request',
    );
  });
});

describe('WP-314i capture from a drop', () => {
  /** A session whose http-in route answers with `answers` in turn; its artifacts are fixed. */
  function fakeTarget(answers: { status: number; artifactId?: string }[], filename: string) {
    const t: Target = {
      async open(): Promise<Session> {
        return {
          tenantId: 't',
          outboundChannels: [],
          async drop() {},
          async dropAnswered() {
            return answers.shift();
          },
          async outbound() {
            return [];
          },
          async artifacts() {
            return [
              {
                kind: 'file',
                direction: 'in',
                status: 'ok',
                stage: 'received',
                ackState: 'none',
                filename,
              },
            ];
          },
          async close() {},
        };
      },
      async close() {},
    };
    return t;
  }

  it('REQ-CH-008 AC5 Q-550 a captured drop artifactId matched by id picks that one artifact of the route; never printed', async () => {
    const { target: t, route } = await target({ auth: 'apiKey' });
    const { result, text } = await run(t, {
      steps: [
        drop({}, 'inbound/orders.csv', 'posted'),
        drop({}, 'inbound/other.csv', 'later'),
        { do: 'capture', name: 'posted-id', from: { drop: 'posted', field: 'artifactId' } },
        { do: 'capture', name: 'later-id', from: { drop: 'later', field: 'artifactId' } },
      ],
      expect: {
        artifacts: [
          { match: { id: '{{capture:posted-id}}', filename: 'orders.csv' }, count: 1 },
          { match: { id: '{{capture:later-id}}', filename: 'orders.csv' }, count: 0 },
          { match: { kind: 'file' }, count: 2 },
        ],
      },
    });
    passed(result);
    expect(route.received).toHaveLength(2);
    for (const r of route.received) expect(text).not.toContain(r.artifactId);
  });

  it('REQ-CH-008 AC5 Q-550 an unmet id match is described as captured, never by its value', async () => {
    const { target: t, route } = await target({ auth: 'apiKey' });
    const { result, text } = await run(t, {
      steps: [
        drop({}, 'inbound/orders.csv', 'posted'),
        { do: 'capture', name: 'posted-id', from: { drop: 'posted', field: 'artifactId' } },
      ],
      expect: { artifacts: [{ match: { id: '{{capture:posted-id}}', direction: 'out' } }] },
    });
    expect(result.symptoms).toEqual([
      'artifact direction=out id=(captured): expected at least 1 match, got 0 within 2 s',
    ]);
    expect(text).not.toContain(route.received[0]?.artifactId);
  });

  it('REQ-CH-008 AC5 a capture from a drop answered without an artifactId fails the capture step', async () => {
    const { result } = await run(fakeTarget([{ status: 401 }], 'x'), {
      steps: [
        drop({ expectStatus: 401 }, 'inbound/orders.csv', 'refused'),
        { do: 'capture', name: 'refused-id', from: { drop: 'refused', field: 'artifactId' } },
      ],
    });
    expect(result).toMatchObject({
      passed: false,
      step: 2,
      symptoms: ['step 2 (capture): drop step refused was answered with no artifactId'],
    });
  });

  it('WP-314i the feature gate runs drop http, capture from drop and outbound http', async () => {
    const root = await tempRoot();
    await writeScenario(
      root,
      'gate',
      v2({
        steps: [
          drop({ auth: 'none' }, 'inbound/orders.csv', 'd'),
          { do: 'capture', name: 'c', from: { drop: 'd', field: 'artifactId' } },
        ],
        expect: {
          outbound: [
            {
              channel: 'out',
              name: '*',
              file: 'expected/order.json',
              compare: 'semantic',
              http: { method: 'PUT' },
            },
          ],
        },
      }),
      { 'inbound/orders.csv': ORDERS },
    );
    const [scenario] = await loadScenarios(root);
    expect(unsupported((scenario as Scenario).manifest)).toEqual([]);
  });
});

describe('WP-314i reports', () => {
  it('REQ-SEC-006 AC6 no report line of these scenarios holds a header value, key, signature or body', () => {
    expect(reports.length).toBeGreaterThan(5);
    for (const text of reports) for (const leak of LEAKS) expect(text).not.toContain(leak);
  });
});
