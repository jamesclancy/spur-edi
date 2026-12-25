import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { Readable } from 'node:stream';
import { createMemoryTrackingStore, MemoryBlobStore, TestClock } from '@spur/adapters-local';
import {
  createChannelRegistry,
  createChannelStateStore,
  createHttpOutAdapter,
  httpOutSettingsSchema,
  pollChannel,
  registerSftpChannel,
} from '@spur/channels';
import { createReferenceSink, createStaticSecretStore } from '@spur/channels/testing';
import { createChannelSettingsRegistry, isSpurError } from '@spur/domain';
import { startSimulatorService } from '@spur/partner-simulator/src/service.ts';
import { WebhookInbox } from '@spur/partner-simulator/src/webhook.ts';
import type { CompiledChannel } from '@spur/ports';
import SftpClient from 'ssh2-sftp-client';
import { GenericContainer, type StartedTestContainer, Wait } from 'testcontainers';
import { afterAll, beforeAll, describe, expect, it, onTestFinished } from 'vitest';
import { type FaultProxy, startFaultProxy } from '../src/local/fault-proxy.ts';
import type { TwinChannel } from '../src/local/twins/driver.ts';
import { createHttpOutDriver } from '../src/local/twins/http-out.ts';

// WP-314n on the compose twins: the product's own sftp channel adapters (packages/channels)
// reach the atmoz/sftp twin pinned in docker/compose.yaml (Testcontainers, random host port)
// through the runner's fault proxy, and the product's http-out adapter reaches the partner
// simulator with a status fault the runner's http-out driver set (WP-408c).

const USER = 'spur';
const PASSWORD = 'int-test-sftp-password';
const TENANT = '0190a8f0-0000-7000-8000-000000000001';
const SECRET_REF = 'channel/sftp-faults';
const OFF = { destinations: { enforce: false, allowedNetworks: [] } } as const;

function composeSftpImage(): string {
  const compose = readFileSync(new URL('../../../docker/compose.yaml', import.meta.url), 'utf8');
  const image = /^ {2}sftp:\n {4}image: (\S+)$/m.exec(compose)?.[1];
  if (image === undefined) throw new Error('docker/compose.yaml has no sftp image');
  return image;
}

let sftp: StartedTestContainer;
let hostKeys: string[] = [];
let driver: SftpClient;
let folders = 0;

beforeAll(async () => {
  sftp = await new GenericContainer(composeSftpImage())
    .withCommand([`${USER}:${PASSWORD}:1001::upload`])
    .withExposedPorts(22)
    .withWaitStrategy(Wait.forLogMessage(/Server listening on/))
    .start();
  const prints = await sftp.exec([
    'sh',
    '-c',
    'for f in /etc/ssh/ssh_host_*_key.pub; do ssh-keygen -lf "$f"; done',
  ]);
  hostKeys = [...prints.output.matchAll(/SHA256:[A-Za-z0-9+/]{43}/g)].map((m) => m[0]);
  driver = new SftpClient('driver');
  await driver.connect({
    host: sftp.getHost(),
    port: sftp.getMappedPort(22),
    username: USER,
    password: PASSWORD,
  });
});

afterAll(async () => {
  await driver?.end();
  await sftp?.stop();
});

async function freshFolder(): Promise<string> {
  const base = `/upload/faults-${++folders}`;
  for (const sub of ['in', 'out']) await driver.mkdir(`${base}/${sub}`, true);
  return base;
}

async function proxy(): Promise<FaultProxy> {
  const p = await startFaultProxy({ host: sftp.getHost(), port: sftp.getMappedPort(22) });
  onTestFinished(() => p.close());
  return p;
}

const registry = createChannelRegistry(createChannelSettingsRegistry());
registerSftpChannel(registry, { ...OFF, idleCloseMs: 0 });
const logger = { info() {}, warn() {}, error() {} };

/** The channel as the product holds it once bound: host and port name the fault proxy. */
function channel(
  p: FaultProxy,
  direction: 'in' | 'out',
  settings: Record<string, unknown>,
): CompiledChannel {
  return {
    id: '0190a8f0-0000-7000-8000-0000000000d9',
    code: `sftp-${direction}`,
    name: 'SFTP twin behind the fault proxy',
    direction,
    type: 'sftp',
    settings: {
      host: p.host,
      port: p.port,
      username: USER,
      hostKeys,
      connectTimeoutMs: 5_000,
      operationTimeoutMs: 5_000,
      ...settings,
    } as CompiledChannel['settings'],
    secretRef: SECRET_REF,
    timezone: 'UTC',
    archive: false,
  };
}

// Ahead of the twin's clock, so a file written now is old enough for `minAgeSeconds: 0`.
const clock = () => new TestClock(new Date(Date.now() + 5_000));

function outgoing(filename: string, bytes: Uint8Array) {
  return {
    artifactId: '0190a8f0-0000-7000-8000-0000000000a7',
    filename,
    size: bytes.length,
    sha256: createHash('sha256').update(bytes).digest('hex'),
    open: async () => Readable.from([Buffer.from(bytes)]),
  };
}

async function send(p: FaultProxy, base: string, name: string, bytes: Uint8Array) {
  const c = channel(p, 'out', { outboundPath: `${base}/out` });
  const settings = registry.parseSettings('sftp', 'out', c.settings);
  return registry
    .get('sftp', 'out')
    .send(
      {
        tenantId: TENANT,
        channel: c,
        runId: 'r',
        clock: clock(),
        logger,
        signal: new AbortController().signal,
      },
      outgoing(name, bytes),
      settings as never,
      { password: PASSWORD },
    )
    .then(
      () => undefined,
      (error: unknown) => error,
    );
}

function poller(p: FaultProxy, base: string) {
  const now = clock();
  const tracking = createMemoryTrackingStore({ clock: now });
  const blobs = new MemoryBlobStore({ clock: now });
  const secrets = createStaticSecretStore({ [SECRET_REF]: { password: PASSWORD } });
  const state = createChannelStateStore(tracking, now, TENANT);
  let run = 0;
  return async () => {
    const sink = createReferenceSink({ blobs, tracking, clock: now });
    const result = await pollChannel(
      channel(p, 'in', { inboundPath: `${base}/in`, minAgeSeconds: 0, postAction: 'delete' }),
      {
        tenantId: TENANT,
        registry,
        secrets,
        state,
        sink,
        clock: now,
        logger,
        runId: `0190a8f0-0000-7000-8000-${(++run).toString(16).padStart(12, '0')}`,
      },
    );
    const received = await Promise.all(
      sink.received.map(async (r) => {
        const chunks: Buffer[] = [];
        for await (const chunk of await blobs.get(r.blobKey)) chunks.push(Buffer.from(chunk));
        return { filename: r.filename, bytes: Buffer.concat(chunks) };
      }),
    );
    return { result, received };
  };
}

const names = async (dir: string) => (await driver.list(dir)).map((e) => e.name).sort();

describe('sftp channel faults through the fault proxy (WP-314n, integration)', () => {
  it('WP-314n AC2 REQ-ENG-006 an sftp outbound channel that is down fails delivery as retryable; after clear the file is delivered once', async () => {
    const base = await freshFolder();
    const p = await proxy();
    const bytes = Buffer.from('UNB+UNOC:3+SENDER+RECEIVER+261225:1000+1');
    p.set({ mode: 'down' });
    const failed = await send(p, base, 'ORDERS_1.edi', bytes);
    expect(isSpurError(failed)).toBe(true);
    expect(failed).toMatchObject({ code: 'CHANNEL_UNREACHABLE', retryable: true });
    expect(await names(`${base}/out`)).toEqual([]);

    p.set({ mode: 'clear' });
    expect(await send(p, base, 'ORDERS_1.edi', bytes)).toBeUndefined();
    expect(await names(`${base}/out`)).toEqual(['ORDERS_1.edi']);
    expect(Buffer.from(await driver.get(`${base}/out/ORDERS_1.edi`)).equals(bytes)).toBe(true);
  });

  it('WP-314n AC3 REQ-CH-002 NFR-08 an sftp inbound channel that is slow still receives the file whole', async () => {
    const base = await freshFolder();
    const p = await proxy();
    const big = Buffer.from(Array.from({ length: 200_000 }, (_, i) => (i * 7) % 256));
    await driver.put(big, `${base}/in/slow.edi`);
    p.set({ mode: 'slow', latencyMs: 20, bytesPerSecond: 400_000 });
    const { result, received } = await poller(p, base)();
    expect(result).toMatchObject({ received: 1 });
    expect(received.map((r) => r.filename)).toEqual(['slow.edi']);
    expect(received[0]?.bytes.equals(big)).toBe(true);
    expect(await names(`${base}/in`)).toEqual([]);
  });

  it('WP-314n AC3 REQ-CH-002 a cut mid-download leaves the remote file untouched, and a later poll after clear receives it', async () => {
    const base = await freshFolder();
    const p = await proxy();
    const big = Buffer.from(Array.from({ length: 400_000 }, (_, i) => (i * 13) % 256));
    await driver.put(big, `${base}/in/cut.edi`);
    // Past the handshake and the listing, well before the end of the download.
    p.set({ mode: 'cut', afterBytes: 150_000 });
    const poll = poller(p, base);
    const cut = await poll();
    expect(cut.received).toEqual([]);
    // The poll fails; the code it ends with is the channel package's (a follow-up: INTERNAL today).
    expect(cut.result.errorCode).toBeDefined();
    expect(p.stats.faulted).toBeGreaterThan(0);
    expect(await names(`${base}/in`)).toEqual(['cut.edi']);
    expect(Buffer.from(await driver.get(`${base}/in/cut.edi`)).equals(big)).toBe(true);

    p.set({ mode: 'clear' });
    const later = await poll();
    expect(later.received.map((r) => r.filename)).toEqual(['cut.edi']);
    expect(later.received[0]?.bytes.equals(big)).toBe(true);
    expect(await names(`${base}/in`)).toEqual([]);
  });
});

describe('http-out status faults with the product adapter (WP-314n, integration)', () => {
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

  async function deliver(url: string) {
    const now = new TestClock('2026-12-25T10:00:00.000Z');
    // The adapter's retry pauses are skipped; its attempts are what the twin counts.
    const adapter = createHttpOutAdapter({ clock: now, sleep: async () => {}, ...OFF });
    const settings = httpOutSettingsSchema.parse({ url });
    const c: CompiledChannel = {
      id: '0190a8f0-0000-7000-8000-0000000000e1',
      code: 'post',
      name: 'Partner HTTP',
      direction: 'out',
      type: 'http-out',
      settings: settings as CompiledChannel['settings'],
      secretRef: 'channel/http-out',
      timezone: 'UTC',
      archive: false,
    };
    return adapter
      .send(
        {
          tenantId: TENANT,
          channel: c,
          runId: 'r',
          clock: now,
          logger,
          signal: new AbortController().signal,
        },
        outgoing('INVOIC_1.edi', Buffer.from('ISA*00*~')),
        settings,
        {},
      )
      .then(
        () => undefined,
        (error: unknown) => error,
      );
  }

  it('WP-314n AC4 REQ-CH-009 status 503 times 2 is delivered on the third attempt and read as one file; status 400 ends CHANNEL_REJECTED with no file', async () => {
    const base = await simulator();
    const twin = createHttpOutDriver({ twinUrl: base });
    const at = (path: string): TwinChannel => ({
      id: 'c1',
      code: 'post',
      direction: 'out',
      type: 'http-out',
      settings: { url: `${base}${path}` },
    });
    const recovering = at('/capture/faults/recover');
    await twin.statusFault?.set(recovering, 503, 2);
    expect(await deliver(String(recovering.settings.url))).toBeUndefined();
    const files = await twin.list(recovering, {});
    expect(files.map((f) => Buffer.from(f.bytes).toString())).toEqual(['ISA*00*~']);
    const attempts = (await (
      await fetch(`${base}/_captures?prefix=${encodeURIComponent('/capture/faults/recover')}`)
    ).json()) as { captures: { answeredStatus: number }[] };
    expect(attempts.captures.map((c) => c.answeredStatus)).toEqual([503, 503, 200]);

    const rejecting = at('/capture/faults/reject');
    await twin.statusFault?.set(rejecting, 400);
    expect(await deliver(String(rejecting.settings.url))).toMatchObject({
      code: 'CHANNEL_REJECTED',
    });
    expect(await twin.list(rejecting, {})).toEqual([]);
    await twin.statusFault?.clear(rejecting);
  });
});
