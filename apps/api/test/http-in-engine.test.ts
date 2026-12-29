import { readdirSync, readFileSync } from 'node:fs';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createEngineHandlers } from '@spur/engine';
import { parseGrammar } from '@spur/grammar';
import type { CompiledChannel, CompiledConfig } from '@spur/ports';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { apiChannelRegistry } from '../src/channel-registry.ts';
import { startLocalServer } from '../src/node-adapter.ts';
import { type Api, startLocalApi } from '../src/wiring.ts';
import { captureLogger, offlineChannelClients } from './fakes.ts';

// WP-405c: `POST /inbound/{tenant}/{channel}` on the local API hands the file to the engine, over
// the memory adapter set that `startLocalApi` builds for `pnpm dev:lite`.

// Port 1 on loopback refuses connections; nothing here reaches the database.
const DOWN = 'postgres://spur_app:dev-only@127.0.0.1:1/spur';
const id = (n: number) => `01940000-0000-7000-8000-${n.toString(16).padStart(12, '0')}`;
const TENANT = id(0xa);
const ROUTE = id(0xd1);
const IN = id(0xc1);
const OUT = id(0xc2);
const API_KEY = 'api-key-for-the-wp-405c-test';

const ORDERS =
  "UNB+UNOC:3+SPURBUYER:ZZ+SPURSUPPLIER:ZZ+261221:0930+IC1'UNH+1+ORDERS:D:96A:UN'BGM+220+PO-1+9'DTM+137:20261221:102'NAD+BY+B::9'NAD+SU+S::9'LIN+1++ITEM:EN'QTY+21:1'UNS+S'UNT+9+1'UNZ+1+IC1'";

/** Without its code list references: the tenant here has no code lists. */
const withoutCodes = (value: unknown): unknown =>
  Array.isArray(value)
    ? value.map(withoutCodes)
    : typeof value === 'object' && value !== null
      ? Object.fromEntries(
          Object.entries(value)
            .filter(([k]) => k !== 'codes')
            .map(([k, v]) => [k, withoutCodes(v)]),
        )
      : value;

const grammar = withoutCodes(
  parseGrammar(
    readFileSync(
      new URL(
        '../../../packages/grammar-packs/samples/edifact/ORDERS_D96A.sample.yaml',
        import.meta.url,
      ),
      'utf8',
    ),
    'yaml',
  ),
) as ReturnType<typeof parseGrammar>;

const partner = (pid: string, code: string, value: string) => ({
  id: pid,
  code,
  name: code,
  isSelf: false,
  ackSlaMinutes: 60,
  attributes: {},
  identifiers: [{ standard: 'edifact' as const, qualifier: 'ZZ', value }],
  groupIds: [],
});

/** A passthrough route from an `http-in` channel to a local folder. */
function config(folder: string, inSettings: Record<string, unknown>): CompiledConfig {
  const channel = (
    cid: string,
    direction: 'in' | 'out',
    type: string,
    settings: Record<string, unknown>,
  ): CompiledChannel => ({
    id: cid,
    code: direction.toUpperCase(),
    name: direction,
    direction,
    type,
    settings: settings as CompiledChannel['settings'],
    ...(direction === 'in' ? { secretRef: `channel/${cid}` } : {}),
    timezone: 'UTC',
    archive: false,
  });
  return {
    tenantId: TENANT,
    version: 1,
    checksum: '',
    builtAt: '2026-12-21T00:00:00.000Z',
    alertRules: [],
    webhooks: [],
    routes: [
      {
        id: ROUTE,
        code: 'ORDERS',
        name: 'Orders',
        mode: 'passthrough',
        settings: {},
        inbound: [{ id: 'in', channelId: IN, unknownPartnerPolicy: 'accept', seq: 1 }],
        outbound: [{ id: 'out', channelId: OUT, mergePolicy: { kind: 'none' }, seq: 1 }],
      },
    ],
    translationRules: [],
    grammars: [
      {
        id: 'orders',
        editype: 'edifact',
        messageType: grammar.messageType,
        version: grammar.version,
        checksum: '',
        body: grammar as unknown as CompiledConfig['grammars'][number]['body'],
      },
    ],
    mappingBundles: [],
    codeLists: [],
    envelopeProfiles: [
      {
        id: 'p',
        editype: 'edifact',
        settings: {
          editype: 'edifact',
          unaEmission: 'when-non-default',
          syntaxIdentifier: 'UNOC',
          syntaxVersion: '3',
          sender: { id: 'SPUR', qualifier: 'ZZ' },
          recipient: { id: 'DEMOBUYER', qualifier: 'ZZ' },
          testIndicator: false,
        },
      },
    ],
    partners: [
      partner(id(0xe1), 'BUYER', 'SPURBUYER'),
      partner(id(0xe2), 'SUPPLIER', 'SPURSUPPLIER'),
    ],
    partnerGroups: [],
    channels: [
      channel(IN, 'in', 'http-in', { auth: 'apiKey', ...inSettings }),
      channel(OUT, 'out', 'localdir', { folder }),
    ],
  };
}

/** The local API on the memory adapter set, served on a random port. */
async function localApi(
  inSettings: Record<string, unknown> = {},
  env: Record<string, string> = {},
) {
  const folder = await mkdtemp(join(tmpdir(), 'spur-wp405c-'));
  onTestFinished(() => rm(folder, { recursive: true, force: true }));
  const api: Api = await startLocalApi(
    { SPUR_DATABASE_URL: DOWN, SPUR_RUNTIME: 'memory', ...env },
    captureLogger(),
  );
  onTestFinished(() => api.close());
  const { adapters } = api;
  await adapters.configSnapshots.publish(TENANT, config(folder, inSettings));
  await adapters.secrets.put(`channel/${IN}`, { apiKey: API_KEY });
  // Port 0: other builders run tests at the same time, so never a fixed port.
  const server: Server = await startLocalServer({
    graphql: api.yoga,
    inbound: api.inbound,
    port: 0,
    host: '127.0.0.1',
  });
  onTestFinished(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const sends = vi.spyOn(adapters.queue, 'send');
  const post = async (body: string | ReadableStream<Uint8Array>, key?: string) => {
    const response = await fetch(`${base}/inbound/${TENANT}/${IN}?filename=orders.edi`, {
      method: 'POST',
      headers: {
        'content-type': 'application/edifact',
        'x-spur-api-key': API_KEY,
        ...(key === undefined ? {} : { 'idempotency-key': key }),
      },
      body,
      // A stream body is sent chunked, without a Content-Length.
      ...(typeof body === 'string' ? {} : { duplex: 'half' }),
    } as RequestInit);
    return { status: response.status, body: (await response.json()) as Record<string, unknown> };
  };
  const artifactOf = async (artifactId: unknown) => {
    const found = await adapters.tracking.getArtifact(TENANT, String(artifactId));
    if (found === null) throw new Error(`missing artifact ${String(artifactId)}`);
    return found;
  };
  return { api, adapters, folder, post, sends, artifactOf };
}

/** Runs a worker on the API's adapters until `done` passes. */
async function workUntil(adapters: Api['adapters'], done: () => Promise<void>): Promise<void> {
  const stop = await adapters.consumer.start(
    createEngineHandlers({
      adapters,
      channels: apiChannelRegistry({
        ...offlineChannelClients,
        clock: adapters.clock,
        localdir: true,
        destinations: { enforce: false, allowedNetworks: [] },
      }),
      log: captureLogger(),
      metrics: () => {},
    }),
  );
  try {
    await vi.waitFor(done, { timeout: 10_000, interval: 20 });
  } finally {
    await stop();
  }
}

/** Jobs sent per queue so far. */
const jobsSent = (sends: { mock: { calls: unknown[][] } }) =>
  sends.mock.calls.map(([queue, jobs]) => [queue, (jobs as unknown[]).length]);

describe('WP-405c REQ-CH-008 section 8 "Event" http-in on the local API reaches the engine', () => {
  it('REQ-CH-008 AC1 a POST gets 202, an event run and an ingest job, and a worker sends the file', async () => {
    const { api, adapters, folder, post, sends, artifactOf } = await localApi();
    const reply = await post(ORDERS);
    expect(reply.status).toBe(202);
    const file = await artifactOf(reply.body.artifactId);
    expect(file).toMatchObject({ kind: 'file', direction: 'in', stage: 'received' });
    expect(await adapters.tracking.getRun(TENANT, file.runId)).toMatchObject({
      trigger: 'event',
      routeId: ROUTE,
      status: 'running',
    });
    // The receive stage's job: the first job of the file, on the API's own queue.
    expect(jobsSent(sends)).toEqual([['process', 1]]);
    expect(sends.mock.calls[0]?.[1]).toMatchObject([
      { tenantId: TENANT, artifactId: file.id, runId: file.runId, stage: 'received' },
    ]);

    // A worker built on the same adapters consumes that queue.
    const stop = await adapters.consumer.start(
      createEngineHandlers({
        adapters,
        channels: apiChannelRegistry({
          ...offlineChannelClients,
          clock: adapters.clock,
          localdir: true,
          destinations: { enforce: false, allowedNetworks: [] },
        }),
        log: captureLogger(),
        metrics: () => {},
      }),
    );
    try {
      await vi.waitFor(
        async () =>
          expect(await adapters.tracking.getRun(TENANT, file.runId)).toMatchObject({
            status: 'ok',
          }),
        { timeout: 10_000, interval: 20 },
      );
    } finally {
      await stop();
    }
    const written = await readdir(folder);
    expect(written).toEqual(['orders.edi']);
    expect(readFileSync(join(folder, 'orders.edi'), 'utf8')).toContain('BGM+220+PO-1+9');
    expect(api.env.SPUR_RUNTIME).toBe('memory');
  });

  it('REQ-CH-008 AC2 a repeated Idempotency-Key with the same body sends no second job; another body is 409', async () => {
    const { post, sends } = await localApi();
    const first = await post(ORDERS, 'key-1');
    const again = await post(ORDERS, 'key-1');
    expect(first.status).toBe(202);
    expect(again).toEqual({ status: 202, body: { artifactId: first.body.artifactId } });
    expect(jobsSent(sends)).toEqual([['process', 1]]);
    const other = await post(ORDERS.replace('PO-1', 'PO-2'), 'key-1');
    expect(other.status).toBe(409);
    expect(other.body).toMatchObject({ error: { code: 'CONFLICT' } });
    expect(jobsSent(sends)).toEqual([['process', 1]]);
  });

  it('REQ-CH-003 AC3 Q-896 a duplicate with a new key and policy skip is discarded by its process job', async () => {
    const { post, artifactOf, adapters } = await localApi({ duplicatePolicy: 'skip' });
    const first = await post(ORDERS, 'key-1');
    const second = await post(ORDERS, 'key-2');
    expect(second.status).toBe(202);
    expect(second.body.artifactId).not.toBe(first.body.artifactId);
    expect(await artifactOf(second.body.artifactId)).toMatchObject({ status: 'queued' });
    await workUntil(adapters, async () =>
      expect(await artifactOf(second.body.artifactId)).toMatchObject({ status: 'discarded' }),
    );
    expect(await artifactOf(first.body.artifactId)).toMatchObject({ status: 'ok' });
  });

  it('REQ-CH-003 AC3 Q-896 a duplicate with a new key and policy error fails with DUPLICATE_FILE', async () => {
    const { post, artifactOf, adapters } = await localApi({ duplicatePolicy: 'error' });
    const first = await post(ORDERS, 'key-1');
    const second = await post(ORDERS, 'key-2');
    expect(second.status).toBe(202);
    const { runId } = await artifactOf(second.body.artifactId);
    // A refused duplicate ends its own run (CR-031), from its process job's handler.
    await workUntil(adapters, async () =>
      expect(await adapters.tracking.getRun(TENANT, runId)).toMatchObject({ status: 'error' }),
    );
    expect(await artifactOf(second.body.artifactId)).toMatchObject({
      status: 'error',
      error: { code: 'DUPLICATE_FILE', details: { firstArtifactId: first.body.artifactId } },
    });
  });

  it('REQ-CH-003 AC3 a duplicate with a new key and policy allow is queued with its own job', async () => {
    const { post, artifactOf, sends } = await localApi({ duplicatePolicy: 'allow' });
    await post(ORDERS, 'key-1');
    const second = await post(ORDERS, 'key-2');
    expect(second.status).toBe(202);
    expect(await artifactOf(second.body.artifactId)).toMatchObject({ status: 'queued' });
    const jobs = sends.mock.calls.flatMap(([, sent]) => sent as { artifactId: string }[]);
    expect(jobs.map((j) => j.artifactId)).toContain(second.body.artifactId);
  });

  it('NFR-08 AC4 a blob store failure is a 5xx reply and sends no job', async () => {
    const { post, sends, adapters } = await localApi();
    vi.spyOn(adapters.blobs, 'put').mockRejectedValueOnce(new Error('blob store down'));
    const reply = await post(ORDERS, 'key-1');
    expect(reply.status).toBeGreaterThanOrEqual(500);
    expect(reply.status).toBeLessThan(600);
    expect(sends).not.toHaveBeenCalled();
  });
});

describe('WP-715 NFR-06 SPUR_MAX_FILE_BYTES on the local API http-in', () => {
  const size = Buffer.byteLength(ORDERS);
  const chunked = (text: string) =>
    new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(Buffer.from(text.slice(0, 10)));
        c.enqueue(Buffer.from(text.slice(10)));
        c.close();
      },
    });

  it('NFR-06 AC5 a file just under the cap is 202; one just over is 413 FILE_TOO_LARGE with no job', async () => {
    const { post, sends } = await localApi({}, { SPUR_MAX_FILE_BYTES: String(size + 1) });
    expect((await post(ORDERS)).status).toBe(202);
    const over = await post(`${ORDERS}\n\n`);
    expect(over).toMatchObject({ status: 413, body: { error: { code: 'FILE_TOO_LARGE' } } });
    const streamed = await post(chunked(`${ORDERS}\n\n`));
    expect(streamed).toMatchObject({ status: 413, body: { error: { code: 'FILE_TOO_LARGE' } } });
    expect(jobsSent(sends)).toEqual([['process', 1]]);
  });
});

describe('WP-405c AC5 the API runs on the engine sink, not the reference sink', () => {
  it('REQ-ARC-005 AC5 no module under apps/api/src imports @spur/channels/testing', () => {
    const src = new URL('../src/', import.meta.url);
    const files = (readdirSync(src, { recursive: true }) as string[]).filter((f) =>
      /\.[cm]?tsx?$/.test(f),
    );
    expect(files.length).toBeGreaterThan(10);
    const importers = files.filter((f) =>
      readFileSync(new URL(f, src), 'utf8').includes('@spur/channels/testing'),
    );
    expect(importers).toEqual([]);
  });
});
