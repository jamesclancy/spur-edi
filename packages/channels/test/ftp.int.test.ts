import { randomBytes, X509Certificate } from 'node:crypto';
import { createServer } from 'node:net';
import {
  createMemoryTrackingStore,
  MemoryBlobStore,
  SystemClock,
  TestClock,
} from '@spur/adapters-local';
import { createChannelSettingsRegistry } from '@spur/domain';
import type { CompiledChannel } from '@spur/ports';
import { Client } from 'basic-ftp';
import { getContainerRuntimeClient } from 'testcontainers';
import { describe, expect, inject, it } from 'vitest';
import { tempName } from '../src/filename.ts';
import { createFtpChannelAdapters, type FtpClientFactory } from '../src/ftp/index.ts';
import { pollChannel } from '../src/poll.ts';
import { createChannelRegistry } from '../src/registry.ts';
import { createChannelStateStore } from '../src/state.ts';
import { testChannel } from '../src/test-connection.ts';
import {
  CONTRACT_BYTES,
  createReferenceSink,
  createStaticSecretStore,
  describeInboundChannel,
  describeOutboundChannel,
  type InboundChannelHarness,
  type OutboundChannelHarness,
} from '../testing/index.ts';
import { captureLogger, OFF, TENANT } from './helpers.ts';

// WP-404 integration tests against the pure-ftpd twin pinned in docker/compose.yaml, started by
// test/ftp-global-setup.ts with Testcontainers on random host ports.

const twin = inject('ftpTwin');
const clock = new SystemClock();

async function sh(command: string): Promise<string> {
  const runtime = await getContainerRuntimeClient();
  const container = runtime.container.getById(twin.containerId);
  const result = await runtime.container.exec(container, ['sh', '-c', command]);
  if (result.exitCode !== 0) throw new Error(`exec failed (${result.exitCode}): ${result.output}`);
  return result.output;
}

const b64 = (bytes: Uint8Array): string => Buffer.from(bytes).toString('base64');

/** A fresh folder under the FTP home, owned by the FTP user; returns its absolute FTP path. */
async function freshFolder(...subfolders: string[]): Promise<string> {
  const name = `case-${randomBytes(6).toString('hex')}`;
  const dirs = subfolders.map((s) => `${twin.home}/${name}/${s}`).join(' ');
  await sh(`mkdir -p ${dirs} && chown -R ftpuser:ftpgroup ${twin.home}/${name}`);
  return `/${name}`;
}

/** Writes a file on the twin outside the adapter, as the FTP user owns it. */
async function writeRemote(path: string, bytes: Uint8Array, append = false): Promise<void> {
  const target = `${twin.home}${path}`;
  await sh(
    `printf %s '${b64(bytes)}' | base64 -d ${append ? '>>' : '>'} '${target}' && chown ftpuser:ftpgroup '${target}'`,
  );
}

async function listRemote(folder: string): Promise<string[]> {
  const out = await sh(`ls -A '${twin.home}${folder}'`);
  return out.split('\n').filter((n) => n.trim() !== '');
}

async function readRemote(path: string): Promise<Uint8Array | undefined> {
  const out = await sh(
    `if [ -f '${twin.home}${path}' ]; then echo F; base64 -w0 '${twin.home}${path}'; fi`,
  );
  const [found, data = ''] = out.split('\n');
  return found === 'F' ? new Uint8Array(Buffer.from(data.trim(), 'base64')) : undefined;
}

async function closedPort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  await new Promise((resolve) => server.close(resolve));
  if (address === null || typeof address === 'string') throw new Error('no port');
  return address.port;
}

/** basic-ftp clients whose protocol log is kept, to check passive mode and TLS. */
function instrumented(): { factory: FtpClientFactory; log: string[] } {
  const log: string[] = [];
  const factory: FtpClientFactory = (timeoutMs) => {
    const client = new Client(timeoutMs);
    client.ftp.log = (message: string) => {
      log.push(message);
    };
    return client;
  };
  return { factory, log };
}

const basename = (path: string): string => path.slice(path.lastIndexOf('/') + 1);

/** `write:<name>` and `rename:<from>-><to>` from the client's command log. */
function operations(log: string[]): string[] {
  const ops: string[] = [];
  let from: string | undefined;
  for (const line of log) {
    const stor = /^> STOR (.+)$/.exec(line);
    if (stor?.[1] !== undefined) ops.push(`write:${basename(stor[1])}`);
    const rnfr = /^> RNFR (.+)$/.exec(line);
    if (rnfr?.[1] !== undefined) from = basename(rnfr[1]);
    const rnto = /^> RNTO (.+)$/.exec(line);
    if (rnto?.[1] !== undefined) ops.push(`rename:${from}->${basename(rnto[1])}`);
  }
  return ops;
}

type Mode = 'plain' | 'explicit';

function connection(mode: Mode): Record<string, unknown> {
  // Default 30 s timeout: pure-ftpd hashes the password and delays a refused login by several
  // seconds, more when the machine is busy.
  const base = { host: twin.host, port: twin.port, username: twin.username };
  return mode === 'plain'
    ? base
    : { ...base, tlsMode: 'explicit', caCertificate: twin.certificatePem };
}

const typeOf = (mode: Mode) => (mode === 'plain' ? 'ftp' : 'ftps');

function inboundHarness(mode: Mode): () => Promise<InboundChannelHarness> {
  return async () => {
    const folder = await freshFolder('in', 'done');
    const { factory } = instrumented();
    const adapters = createFtpChannelAdapters({ ...OFF, clientFactory: factory });
    const settings = { ...connection(mode), inboundPath: `${folder}/in` };
    return {
      adapter: mode === 'plain' ? adapters.ftpInbound : adapters.ftpsInbound,
      settings,
      secrets: { password: twin.password },
      wrongSecrets: { password: 'wrong-password-for-twin' },
      unreachableSettings: { ...settings, host: '127.0.0.1', port: await closedPort() },
      moveTo: `${folder}/done`,
      remote: {
        put: (name, bytes) => writeRemote(`${folder}/in/${name}`, bytes),
        append: (name, bytes) => writeRemote(`${folder}/in/${name}`, bytes, true),
        names: () => listRemote(`${folder}/in`),
        movedNames: () => listRemote(`${folder}/done`),
      },
      tracking: createMemoryTrackingStore({ clock }),
      blobs: new MemoryBlobStore({ clock }),
      clock,
    };
  };
}

function outboundHarness(mode: Mode): () => Promise<OutboundChannelHarness> {
  return async () => {
    const folder = await freshFolder('out');
    const { factory, log } = instrumented();
    const adapters = createFtpChannelAdapters({ ...OFF, clientFactory: factory });
    const settings = { ...connection(mode), outboundPath: `${folder}/out` };
    return {
      adapter: mode === 'plain' ? adapters.ftpOutbound : adapters.ftpsOutbound,
      settings,
      secrets: { password: twin.password },
      wrongSecrets: { password: 'wrong-password-for-twin' },
      unreachableSettings: { ...settings, host: '127.0.0.1', port: await closedPort() },
      remote: {
        put: (name, bytes) => writeRemote(`${folder}/out/${name}`, bytes),
        read: (name) => readRemote(`${folder}/out/${name}`),
        names: () => listRemote(`${folder}/out`),
        operations: async () => operations(log),
      },
      clock,
    };
  };
}

// AC1: plain FTP in passive mode; AC2: explicit TLS. Both directions, both contract suites.
describeInboundChannel('ftp (pure-ftpd twin, passive mode)', inboundHarness('plain'));
describeOutboundChannel('ftp (pure-ftpd twin, passive mode)', outboundHarness('plain'));
describeInboundChannel('ftps explicit TLS (pure-ftpd twin)', inboundHarness('explicit'));
describeOutboundChannel('ftps explicit TLS (pure-ftpd twin)', outboundHarness('explicit'));

const SECRET_REF = 'channel/ftp-int';
const secrets = createStaticSecretStore({ [SECRET_REF]: { password: twin.password } });

function channel(type: string, direction: 'in' | 'out', settings: Record<string, unknown>) {
  return {
    id: '0190a8f0-0000-7000-8000-0000000000c4',
    code: 'ftp-int',
    name: 'FTP integration',
    direction,
    type,
    settings,
    secretRef: SECRET_REF,
    timezone: 'UTC',
    archive: false,
  } as CompiledChannel;
}

function registryFor(factory?: FtpClientFactory) {
  const registry = createChannelRegistry(createChannelSettingsRegistry());
  const adapters = createFtpChannelAdapters(
    factory === undefined ? OFF : { ...OFF, clientFactory: factory },
  );
  registry.registerInbound(adapters.ftpInbound);
  registry.registerOutbound(adapters.ftpOutbound);
  registry.registerInbound(adapters.ftpsInbound);
  registry.registerOutbound(adapters.ftpsOutbound);
  return { registry, adapters };
}

const ctx = (c: CompiledChannel) => ({
  tenantId: '0190a8f0-0000-7000-8000-000000000001',
  channel: c,
  runId: '0190a8f0-0000-7000-8000-0000000000f4',
  clock,
  logger: { info() {}, warn() {}, error() {} },
  signal: new AbortController().signal,
});

const outgoing = (filename: string) => ({
  artifactId: '0190a8f0-0000-7000-8000-0000000000a4',
  filename,
  size: CONTRACT_BYTES.length,
  sha256: '0'.repeat(64),
  open: async () => (await import('node:stream')).Readable.from([Buffer.from(CONTRACT_BYTES)]),
});

/** Uploads and downloads one file with an instrumented client; returns the protocol log. */
async function roundTrip(mode: Mode): Promise<string[]> {
  const { factory, log } = instrumented();
  const { registry, adapters } = registryFor(factory);
  const folder = await freshFolder('out');
  const type = typeOf(mode);
  const out = channel(type, 'out', { ...connection(mode), outboundPath: `${folder}/out` });
  const outSettings = registry.parseSettings(type, 'out', out.settings);
  const adapter = mode === 'plain' ? adapters.ftpOutbound : adapters.ftpsOutbound;
  await adapter.send(ctx(out), outgoing('RT.edi'), outSettings as never, {
    password: twin.password,
  });
  const inSettings = registry.parseSettings(type, 'in', {
    ...connection(mode),
    inboundPath: `${folder}/out`,
  });
  const inbound = mode === 'plain' ? adapters.ftpInbound : adapters.ftpsInbound;
  for await (const file of inbound.poll?.(ctx(out), inSettings as never, {
    password: twin.password,
  }) ?? []) {
    const chunks: Buffer[] = [];
    for await (const chunk of await file.open()) chunks.push(chunk as Buffer);
    expect(new Uint8Array(Buffer.concat(chunks))).toEqual(CONTRACT_BYTES);
  }
  return log;
}

describe('ftp and ftps against the pure-ftpd twin (WP-404)', () => {
  it('REQ-CH-002 ftp data connections use passive mode only (AC1)', async () => {
    const log = await roundTrip('plain');
    const commands = log.filter((l) => l.startsWith('> '));
    expect(commands.some((c) => c === '> EPSV' || c === '> PASV')).toBe(true);
    expect(commands.some((c) => /^> (PORT|EPRT)\b/.test(c))).toBe(false);
    expect(log.some((l) => /^(Uploading to|Downloading from) .*\(No encryption\)$/.test(l))).toBe(
      true,
    );
  });

  it('REQ-SEC-004 ftps explicit: control and data connections are TLS 1.2 or later (AC2)', async () => {
    const log = await roundTrip('explicit');
    const commands = log.filter((l) => l.startsWith('> '));
    expect(commands).toContain('> AUTH TLS');
    expect(commands).toContain('> PROT P');
    expect(commands.some((c) => /^> (PORT|EPRT)\b/.test(c))).toBe(false);
    expect(log.some((l) => /^Control socket is using: TLSv1\.[23]$/.test(l))).toBe(true);
    const data = log.filter((l) => /^(Uploading to|Downloading from) /.test(l));
    expect(data.length).toBeGreaterThanOrEqual(2);
    for (const line of data) expect(line).toMatch(/\(TLSv1\.[23]\)$/);
  });

  const testFtps = async (extra: Record<string, unknown>) => {
    const { registry } = registryFor();
    const settings = {
      host: twin.host,
      port: twin.port,
      username: twin.username,
      tlsMode: 'explicit',
      inboundPath: '/',
      ...extra,
    };
    return testChannel(channel('ftps', 'in', settings), { registry, secrets, clock });
  };

  it('REQ-CH-006 ftps with the self-signed certificate not trusted and no pin fails with CHANNEL_AUTH (AC4)', async () => {
    expect(await testFtps({})).toMatchObject({ ok: false, errorCode: 'CHANNEL_AUTH' });
  });

  it('REQ-CH-006 ftps trusted through caCertificate succeeds (AC4)', async () => {
    expect(await testFtps({ caCertificate: twin.certificatePem })).toMatchObject({
      ok: true,
      errorCode: null,
    });
  });

  it('REQ-CH-006 ftps pinned fingerprint mismatch fails with CHANNEL_AUTH (AC4)', async () => {
    expect(
      await testFtps({
        caCertificate: twin.certificatePem,
        certificateFingerprints: ['ab'.repeat(32)],
      }),
    ).toMatchObject({ ok: false, errorCode: 'CHANNEL_AUTH' });
  });

  it('REQ-CH-006 ftps pinned fingerprint match succeeds', async () => {
    const fingerprint = new X509Certificate(twin.certificatePem).fingerprint256;
    expect(
      await testFtps({
        caCertificate: twin.certificatePem,
        certificateFingerprints: [fingerprint],
      }),
    ).toMatchObject({ ok: true });
  });

  // AC8 wrong password and closed port: the contract suites' `refused credentials` and
  // `unreachable host` tests above run them for both types and directions.

  for (const mode of ['plain', 'explicit'] as const) {
    it(`REQ-CH-005 ${typeOf(mode)} refused upload to a read-only folder gives CHANNEL_REJECTED (AC8)`, async () => {
      const folder = await freshFolder('locked');
      await sh(
        `chown root:root ${twin.home}${folder}/locked && chmod 555 ${twin.home}${folder}/locked`,
      );
      const { registry, adapters } = registryFor();
      const type = typeOf(mode);
      const out = channel(type, 'out', { ...connection(mode), outboundPath: `${folder}/locked` });
      const settings = registry.parseSettings(type, 'out', out.settings);
      const adapter = mode === 'plain' ? adapters.ftpOutbound : adapters.ftpsOutbound;
      await expect(
        adapter.send(ctx(out), outgoing('NOPE.edi'), settings as never, {
          password: twin.password,
        }),
      ).rejects.toMatchObject({ code: 'CHANNEL_REJECTED' });
    });
  }

  // SPEC-Q-102 (answered, option 2, see specs/questions/Q-102.md): the pinned image is built
  // without implicit TLS. AC3 is proven by the stubbed-client unit tests in ftp-session.test.ts
  // and its integration part is dropped for v1. This evidence test stays so that a future image
  // change is noticed: a TLS handshake on the control port fails, because the server greets in
  // plain text.
  it('Q-102 the pinned pure-ftpd image does not serve implicit TLS', async () => {
    const result = await testFtps({ tlsMode: 'implicit', caCertificate: twin.certificatePem });
    expect(result).toMatchObject({ ok: false, errorCode: 'CHANNEL_UNREACHABLE' });
  });
});

describe('ftp and ftps polls skip temporary upload names (WP-415)', () => {
  for (const mode of ['plain', 'explicit'] as const) {
    it(`REQ-CH-002 an ${typeOf(mode)} poll skips a temporary upload name and leaves it on delete (AC2, AC4)`, async () => {
      const folder = await freshFolder('in');
      const temp = tempName('orders.edi');
      await writeRemote(`${folder}/in/${temp}`, CONTRACT_BYTES);
      await writeRemote(`${folder}/in/orders2.edi`, CONTRACT_BYTES);
      // Control: the server lists the temporary name, so the adapter is what leaves it out.
      const raw = new Client(30_000);
      try {
        await raw.access({
          host: twin.host,
          port: twin.port,
          user: twin.username,
          password: twin.password,
        });
        expect((await raw.list(`${folder}/in`)).map((e) => e.name).sort()).toEqual([
          temp,
          'orders2.edi',
        ]);
      } finally {
        raw.close();
      }

      // Ahead of the twin's clock, so a file written now is old enough for `minAgeSeconds: 0`.
      const ahead = new TestClock(new Date(Date.now() + 60_000));
      const tracking = createMemoryTrackingStore({ clock: ahead });
      const sink = createReferenceSink({
        blobs: new MemoryBlobStore({ clock: ahead }),
        tracking,
        clock: ahead,
      });
      const type = typeOf(mode);
      const ch = channel(type, 'in', {
        ...connection(mode),
        inboundPath: `${folder}/in`,
        minAgeSeconds: 0,
        postAction: 'delete',
      });
      const result = await pollChannel(ch, {
        tenantId: TENANT,
        registry: registryFor().registry,
        secrets,
        state: createChannelStateStore(tracking, ahead, TENANT),
        sink,
        clock: ahead,
        logger: captureLogger(),
        runId: '0190a8f0-0000-7000-8000-0000000000f5',
      });
      expect(result).toMatchObject({ received: 1, failed: 0, skipped: { unstable: 0 } });
      expect(sink.received.map((r) => r.filename)).toEqual(['orders2.edi']);
      expect(await listRemote(`${folder}/in`)).toEqual([temp]);
    });
  }
});
