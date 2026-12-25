import { randomBytes } from 'node:crypto';
import { Readable, Transform } from 'node:stream';
import { createMemoryTrackingStore, MemoryBlobStore, TestClock } from '@spur/adapters-local';
import { createChannelSettingsRegistry } from '@spur/domain';
import type { CompiledChannel } from '@spur/ports';
import { Client } from 'basic-ftp';
import { getContainerRuntimeClient } from 'testcontainers';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import type { DestinationResolver } from '../src/destination/index.ts';
import { createFtpChannelAdapters, type FtpClientFactory } from '../src/ftp/index.ts';
import { pollChannel, toChannelError } from '../src/index.ts';
import { createChannelRegistry } from '../src/registry.ts';
import { createChannelStateStore } from '../src/state.ts';
import type { OutgoingFile } from '../src/types.ts';
import { CONTRACT_BYTES, createReferenceSink, createStaticSecretStore } from '../testing/index.ts';
import { type CutProxy, startCutProxy } from './cut-proxy.ts';
import { captureLogger, TENANT } from './helpers.ts';

// The FTP side of the sftp drop fix: a control connection dropped mid-download, mid-upload or
// before the listing fails with CHANNEL_UNREACHABLE, never INTERNAL, for ftp and explicit ftps.
// A TCP proxy in front of the pure-ftpd twin carries the control connection and drops it; data
// connections go to the twin's passive ports, at the control connection's address (127.0.0.1).

const twin = inject('ftpTwin');
const SECRET_REF = 'channel/ftp-drop';
let proxy: CutProxy;

beforeAll(async () => {
  proxy = await startCutProxy(twin.host, twin.port);
});
afterAll(async () => {
  await proxy?.close();
});

// The configured host stays `localhost`, the twin certificate's name, and connects to the proxy
// on 127.0.0.1 through an enforced policy with a fixed resolver.
const resolve: DestinationResolver = async () => [{ address: '127.0.0.1', family: 4 }];
const deps = { destinations: { enforce: true, allowedNetworks: ['127.0.0.0/8'] }, resolve };

async function sh(command: string): Promise<string> {
  const runtime = await getContainerRuntimeClient();
  const container = runtime.container.getById(twin.containerId);
  const result = await runtime.container.exec(container, ['sh', '-c', command]);
  if (result.exitCode !== 0) throw new Error(`exec failed (${result.exitCode}): ${result.output}`);
  return result.output;
}

async function freshFolder(...subfolders: string[]): Promise<string> {
  const name = `drop-${randomBytes(6).toString('hex')}`;
  const dirs = subfolders.map((s) => `${twin.home}/${name}/${s}`).join(' ');
  await sh(`mkdir -p ${dirs} && chown -R ftpuser:ftpgroup ${twin.home}/${name}`);
  return `/${name}`;
}

async function listRemote(folder: string): Promise<string[]> {
  const out = await sh(`ls -A '${twin.home}${folder}'`);
  return out.split('\n').filter((n) => n.trim() !== '');
}

/** 1.5 MB with a pattern, so a payload leak is recognisable and a truncation detectable. */
const big = Uint8Array.from({ length: 1_500_000 }, (_, i) => (i * 31 + (i >> 8)) % 256);

async function putRemote(path: string, bytes: Uint8Array): Promise<void> {
  const client = new Client(30_000);
  try {
    await client.access({
      host: twin.host,
      port: twin.port,
      user: twin.username,
      password: twin.password,
    });
    await client.uploadFrom(Readable.from([Buffer.from(bytes)]), path);
  } finally {
    client.close();
  }
}

type Mode = 'plain' | 'explicit';
const typeOf = (mode: Mode) => (mode === 'plain' ? 'ftp' : 'ftps');

function connection(mode: Mode): Record<string, unknown> {
  const base = { host: 'localhost', port: proxy.port, username: twin.username };
  return mode === 'plain'
    ? base
    : { ...base, tlsMode: 'explicit', caCertificate: twin.certificatePem };
}

function channel(type: string, direction: 'in' | 'out', settings: Record<string, unknown>) {
  return {
    id: '0190a8f0-0000-7000-8000-0000000000c5',
    code: 'ftp-drop',
    name: 'FTP twin behind a cutting proxy',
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
    factory === undefined ? deps : { ...deps, clientFactory: factory },
  );
  registry.registerInbound(adapters.ftpInbound);
  registry.registerOutbound(adapters.ftpOutbound);
  registry.registerInbound(adapters.ftpsInbound);
  registry.registerOutbound(adapters.ftpsOutbound);
  return { registry, adapters };
}

const logger = captureLogger();
// A day ahead, so a file written now is old enough for `minAgeSeconds: 0` whatever the zone
// of the LIST times.
const clockNow = () => new TestClock(new Date(Date.now() + 86_400_000));

function poll(
  mode: Mode,
  folder: string,
  sink: Parameters<typeof pollChannel>[1]['sink'],
  registry = registryFor().registry,
) {
  const clock = clockNow();
  const tracking = createMemoryTrackingStore({ clock });
  const type = typeOf(mode);
  return pollChannel(
    channel(type, 'in', {
      ...connection(mode),
      inboundPath: `${folder}/in`,
      minAgeSeconds: 0,
      postAction: 'delete',
    }),
    {
      tenantId: TENANT,
      registry,
      secrets: createStaticSecretStore({ [SECRET_REF]: { password: twin.password } }),
      state: createChannelStateStore(tracking, clock, TENANT),
      sink,
      clock,
      logger,
      runId: '0190a8f0-0000-7000-8000-0000000000e2',
    },
  );
}

function referenceSink() {
  const clock = clockNow();
  return createReferenceSink({
    blobs: new MemoryBlobStore({ clock }),
    tracking: createMemoryTrackingStore({ clock }),
    clock,
  });
}

function expectSafeUnreachable(error: unknown): void {
  const mapped = toChannelError(error);
  expect(mapped.code).toBe('CHANNEL_UNREACHABLE');
  const text = JSON.stringify({
    message: mapped.message,
    details: mapped.details,
    logs: logger.lines,
  });
  const payload = Buffer.from(big);
  for (const secret of [
    twin.password,
    payload.toString('base64').slice(1_000, 1_100),
    payload.subarray(4_096, 4_160).toString('latin1'),
  ]) {
    expect(text).not.toContain(secret);
  }
}

describe('ftp and ftps control connection dropped mid-operation (REQ-CH-005)', () => {
  for (const mode of ['plain', 'explicit'] as const) {
    const type = typeOf(mode);

    it(`${type} positive control: a send and a poll through the proxy succeed when nothing is dropped`, async () => {
      const folder = await freshFolder('in');
      const { registry, adapters } = registryFor();
      const out = channel(type, 'out', { ...connection(mode), outboundPath: `${folder}/in` });
      const adapter = mode === 'plain' ? adapters.ftpOutbound : adapters.ftpsOutbound;
      await adapter.send(
        {
          tenantId: TENANT,
          channel: out,
          runId: 'r',
          clock: clockNow(),
          logger,
          signal: new AbortController().signal,
        },
        {
          artifactId: '0190a8f0-0000-7000-8000-0000000000aa',
          filename: 'OK.edi',
          size: big.length,
          sha256: '0'.repeat(64),
          open: async () => Readable.from([Buffer.from(big)]),
        },
        registry.parseSettings(type, 'out', out.settings) as never,
        { password: twin.password },
      );
      const reference = referenceSink();
      const result = await poll(mode, folder, reference, registry);
      expect(result).toMatchObject({ received: 1, failed: 0 });
      expect(result.errorCode).toBeUndefined();
    });

    it(`REQ-CH-005 ${type} a connection dropped mid-download fails the poll with CHANNEL_UNREACHABLE and nothing is received`, async () => {
      const folder = await freshFolder('in');
      await putRemote(`${folder}/in/DROP.edi`, big);
      const reference = referenceSink();
      let caught: unknown;
      const sink: typeof reference = {
        received: reference.received,
        async receive(tenantId, ch, file, opts) {
          try {
            return await reference.receive(
              tenantId,
              ch,
              {
                ...file,
                async open() {
                  const source = await file.open();
                  let dropped = false;
                  const cutting = new Transform({
                    transform(chunk, _encoding, done) {
                      if (!dropped) {
                        dropped = true;
                        proxy.cut();
                      }
                      done(null, chunk);
                    },
                  });
                  source.on('error', (error) => cutting.destroy(error));
                  return source.pipe(cutting);
                },
              },
              opts,
            );
          } catch (error) {
            caught = error;
            throw error;
          }
        },
      } as typeof reference;
      const result = await poll(mode, folder, sink);
      expect(result).toMatchObject({ received: 0, failed: 1, errorCode: 'CHANNEL_UNREACHABLE' });
      expect(reference.received).toEqual([]);
      expectSafeUnreachable(caught);
      expect(await listRemote(`${folder}/in`)).toEqual(['DROP.edi']);
    });

    it(`REQ-CH-005 ${type} a connection dropped before the listing fails the poll with CHANNEL_UNREACHABLE`, async () => {
      const folder = await freshFolder('in');
      await putRemote(`${folder}/in/LIST.edi`, CONTRACT_BYTES);
      // A client that drops the control connection just before it lists.
      const factory: FtpClientFactory = (timeoutMs) => {
        const client = new Client(timeoutMs);
        const list = client.list.bind(client);
        client.list = async (path?: string) => {
          proxy.cut();
          await new Promise((r) => setTimeout(r, 100));
          return list(path);
        };
        return client;
      };
      const result = await poll(mode, folder, referenceSink(), registryFor(factory).registry);
      expect(result).toMatchObject({ received: 0, errorCode: 'CHANNEL_UNREACHABLE' });
    });

    it(`REQ-CH-005 REQ-ENG-006 ${type} a connection dropped mid-upload fails the send with CHANNEL_UNREACHABLE and leaves no final name`, async () => {
      const folder = await freshFolder('out');
      const { registry, adapters } = registryFor();
      const out = channel(type, 'out', { ...connection(mode), outboundPath: `${folder}/out` });
      const settings = registry.parseSettings(type, 'out', out.settings);
      const chunk = 64 * 1024;
      let sent = 0;
      const file: OutgoingFile = {
        artifactId: '0190a8f0-0000-7000-8000-0000000000a9',
        filename: 'UPLOAD.edi',
        size: big.length,
        sha256: '0'.repeat(64),
        open: async () =>
          Readable.from(
            (function* () {
              for (let at = 0; at < big.length; at += chunk) {
                if (++sent === 4) proxy.cut();
                yield Buffer.from(big.subarray(at, at + chunk));
              }
            })(),
          ),
      };
      const adapter = mode === 'plain' ? adapters.ftpOutbound : adapters.ftpsOutbound;
      const error = await adapter
        .send(
          {
            tenantId: TENANT,
            channel: out,
            runId: 'r',
            clock: clockNow(),
            logger,
            signal: new AbortController().signal,
          },
          file,
          settings as never,
          { password: twin.password },
        )
        .then(
          () => undefined,
          (e: unknown) => e,
        );
      expect(error).toMatchObject({ code: 'CHANNEL_UNREACHABLE' });
      expectSafeUnreachable(error);
      expect(await listRemote(`${folder}/out`)).not.toContain('UPLOAD.edi');
    });
  }
});
