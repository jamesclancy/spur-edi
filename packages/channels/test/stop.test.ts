import { mkdtempSync, rmSync } from 'node:fs';
import { readdir, readFile, rename, writeFile } from 'node:fs/promises';
import { createServer as createHttpServer } from 'node:http';
import { type AddressInfo, createServer, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { TestClock } from '@spur/adapters-local';
import type { CompiledChannel } from '@spur/ports';
import { afterEach, describe, expect, it } from 'vitest';
import { createAs2OutboundAdapter } from '../src/as2/index.ts';
import { toChannelError } from '../src/errors.ts';
import { tempName } from '../src/filename.ts';
import { createFtpChannelAdapters, type FtpClient } from '../src/ftp/index.ts';
import { createHttpOutAdapter } from '../src/http-out/adapter.ts';
import { createLocaldirOutboundAdapter } from '../src/localdir/index.ts';
import { parseMailMessage } from '../src/mail/mime.ts';
import { createS3OutboundAdapter, type S3ChannelClient } from '../src/s3/index.ts';
import { createSftpOutboundAdapter, type SftpSession } from '../src/sftp/index.ts';
import { createSmtpOutboundAdapter } from '../src/smtp/adapter.ts';
import { openSource, STOP_GRACE_MS, sendStep, tidyStep } from '../src/stop.ts';
import type { AnyOutboundAdapter, OutgoingFile, Secrets, SendReceipt } from '../src/types.ts';
import {
  CONTRACT_BYTES,
  describeOutboundChannel,
  FakeRemote,
  MemoryS3Server,
  type OutboundChannelHarness,
  s3OperationsAsRenames,
  stallingFile,
} from '../testing/index.ts';
import { StubFtpServer } from './ftp-stub.ts';
import { captureLogger, OFF, outboundChannel, runId, TENANT } from './helpers.ts';
import { MEMORY_FINGERPRINT, memorySftp } from './sftp-memory.ts';
import { startSmtpStub } from './smtp-stub.ts';
import { testCertificate } from './tls-cert.ts';

// WP-410: every outbound adapter stops when `ctx.signal` aborts.

const NAME = 'INVOIC_1.edi';
const PASSWORD = 'stub-pass';
const clock = new TestClock('2026-12-23T10:00:00.000Z');
const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** Hooks a test puts around the remote's calls. */
interface Hooks {
  /** Runs after the remote has renamed (or copied) to the final name. */
  renamed?: () => Promise<void> | void;
}

type Harness = OutboundChannelHarness & { opened: () => number; closed: () => number };

function sftpHarness(hooks: Hooks = {}): Harness {
  const remote = new FakeRemote({ clock, password: PASSWORD });
  const { connect, stats } = memorySftp(remote);
  const adapter = createSftpOutboundAdapter({
    ...OFF,
    connect: async (s, secrets, signal) => {
      const session: SftpSession = await connect(s, secrets, signal);
      return {
        ...session,
        async rename(from, to, overwrite) {
          await session.rename(from, to, overwrite);
          await hooks.renamed?.();
        },
      };
    },
  });
  return {
    adapter,
    settings: {
      host: 'localhost',
      username: 'spur',
      hostKeys: [MEMORY_FINGERPRINT],
      outboundPath: '/out',
    },
    secrets: { password: PASSWORD },
    remote: {
      put: async (name, bytes) => remote.put(`/out/${name}`, bytes),
      read: async (name) => remote.read(`/out/${name}`),
      names: async () => remote.list('/out').map((p) => p.slice(5)),
      operations: async () =>
        remote.log.map((op) =>
          op.op === 'rename'
            ? `rename:${op.from.slice(5)}->${op.to.slice(5)}`
            : `${op.op}:${op.path.slice(5)}`,
        ),
      connections: async () => stats.connects,
    },
    clock,
    opened: () => stats.connects,
    closed: () => stats.connects - stats.open,
  };
}

function ftpHarness(type: 'ftp' | 'ftps', hooks: Hooks = {}): Harness {
  const server = new StubFtpServer();
  const clientFactory = (timeoutMs: number): FtpClient => {
    const client = server.factory(timeoutMs);
    const doRename = client.rename.bind(client);
    client.rename = async (from, to) => {
      await doRename(from, to);
      await hooks.renamed?.();
    };
    return client;
  };
  const adapters = createFtpChannelAdapters({ ...OFF, clientFactory });
  return {
    adapter: type === 'ftp' ? adapters.ftpOutbound : adapters.ftpsOutbound,
    settings: {
      host: 'localhost',
      username: 'spur',
      outboundPath: '/out',
      ...(type === 'ftps' ? { tlsMode: 'explicit' } : {}),
    },
    secrets: { password: PASSWORD },
    remote: {
      put: async (name, bytes) => void server.files.set(`/out/${name}`, { bytes }),
      read: async (name) => server.files.get(`/out/${name}`)?.bytes,
      names: async () => [...server.files.keys()].map((k) => k.slice(5)),
      operations: async () =>
        server.calls
          .filter((c) => /^(uploadFrom|rename):/.test(c))
          .map((c) => c.replace('uploadFrom:', 'write:').replaceAll('/out/', '')),
      connections: async () => server.opened,
    },
    clock,
    opened: () => server.opened,
    closed: () => server.closed,
  };
}

function s3Harness(hooks: Hooks = {}): Harness {
  const s3 = new MemoryS3Server({ clock });
  s3.createBucket('drop');
  const clientFactory = (config: Parameters<typeof s3.factory>[0]): S3ChannelClient => {
    const client = s3.factory(config);
    return {
      ...client,
      copy: async (...args) => {
        await client.copy(...args);
        await hooks.renamed?.();
      },
    };
  };
  return {
    adapter: createS3OutboundAdapter({ clientFactory }),
    settings: { bucket: 'drop', keyPrefix: 'out/', region: 'eu-central-1' },
    secrets: {},
    remote: {
      put: async (name, bytes) => s3.putObject('drop', `out/${name}`, bytes),
      read: async (name) => s3.readObject('drop', `out/${name}`),
      names: async () => s3.keys('drop').map((k) => k.slice(4)),
      operations: async () => s3OperationsAsRenames(s3.log, 'out/'),
    },
    clock,
    opened: () => 0,
    closed: () => 0,
  };
}

function localdirHarness(hooks: Hooks = {}): Harness {
  const folder = mkdtempSync(join(tmpdir(), 'spur-stop-'));
  cleanups.push(() => rmSync(folder, { recursive: true, force: true }));
  const adapter = createLocaldirOutboundAdapter({
    fs: {
      rename: async (from, to) => {
        await rename(from, to);
        await hooks.renamed?.();
      },
    },
  });
  return {
    adapter,
    settings: { folder },
    secrets: {},
    remote: {
      put: (name, bytes) => writeFile(join(folder, name), bytes),
      read: async (name) => new Uint8Array(await readFile(join(folder, name))),
      names: () => readdir(folder),
    },
    clock,
    opened: () => 0,
    closed: () => 0,
  };
}

const smtpSettings = (port: number) => ({
  host: '127.0.0.1',
  port,
  security: 'tls',
  caCertificate: testCertificate().cert,
  from: 'edi@spur.example',
  to: ['orders@partner.example'],
});

// The Docker twins run the same suites in the integration tests.
describeOutboundChannel('sftp (memory session)', async () => sftpHarness());
describeOutboundChannel('ftp (stub client)', async () => ftpHarness('ftp'));
describeOutboundChannel('ftps (stub client)', async () => ftpHarness('ftps'));
describeOutboundChannel('smtp (scripted relay)', async () => {
  const stub = await startSmtpStub({ security: 'tls' });
  const attachments = async () => {
    const parsed = await Promise.all(
      stub.messages.map((m) => parseMailMessage(Buffer.from(m.raw, 'latin1'))),
    );
    return parsed.flatMap((m) => m.attachments);
  };
  return {
    adapter: createSmtpOutboundAdapter(OFF),
    settings: smtpSettings(stub.port),
    secrets: { username: 'spur', password: 'pw' },
    checksExisting: false,
    remote: {
      put: async () => {},
      read: async (name) => {
        const content = (await attachments()).find((a) => a.filename === name)?.content;
        return content === undefined ? undefined : new Uint8Array(content);
      },
      names: async () => (await attachments()).map((a) => a.filename ?? ''),
      connections: async () => stub.connections(),
    },
    clock,
    close: () => stub.close(),
  };
});

function send(
  adapter: AnyOutboundAdapter,
  settings: unknown,
  secrets: Secrets,
  file: OutgoingFile,
  signal: AbortSignal,
): Promise<SendReceipt> {
  const channel: CompiledChannel = { ...outboundChannel(), type: adapter.type };
  const ctx = {
    tenantId: TENANT,
    channel,
    runId: runId(1),
    clock,
    logger: captureLogger(),
    signal,
  };
  return adapter.send(ctx, file, adapter.settings.parse(settings), secrets);
}

function outgoing(open?: () => Promise<Readable>): OutgoingFile {
  return {
    artifactId: '0190a8f0-0000-7000-8000-0000000000a1',
    filename: NAME,
    size: CONTRACT_BYTES.length,
    sha256: '0'.repeat(64),
    open: open ?? (async () => Readable.from([Buffer.from(CONTRACT_BYTES)])),
  };
}

const codeOf = (promise: Promise<unknown>): Promise<string> =>
  promise.then(
    () => 'sent',
    (error: unknown) => toChannelError(error).code,
  );

/** Resolves with the outcome's code and the time it took after the abort. */
async function abortAfter(ms: number, start: (signal: AbortSignal) => Promise<unknown>) {
  const controller = new AbortController();
  const outcome = codeOf(start(controller.signal));
  await new Promise((resolve) => setTimeout(resolve, ms));
  const at = performance.now();
  controller.abort();
  const code = await outcome;
  return { code, took: performance.now() - at };
}

const RENAMING = {
  sftp: sftpHarness,
  ftp: (hooks?: Hooks) => ftpHarness('ftp', hooks),
  ftps: (hooks?: Hooks) => ftpHarness('ftps', hooks),
  s3: s3Harness,
  localdir: localdirHarness,
};

for (const [type, make] of Object.entries(RENAMING)) {
  describe(`${type} outbound: abort (WP-410)`, () => {
    it('REQ-ENG-006 AC2 removes the temporary file and closes its connections', async () => {
      const h = make();
      const controller = new AbortController();
      const { file } = stallingFile(NAME, CONTRACT_BYTES, controller);
      const sending = send(h.adapter, h.settings, h.secrets, file, controller.signal);
      expect(await codeOf(sending)).toBe('CHANNEL_UNREACHABLE');
      expect(await h.remote.names()).toEqual([]);
      expect(h.closed()).toBeGreaterThanOrEqual(h.opened());
    });

    it('REQ-ENG-006 AC2 does not rename when the signal aborts as the upload ends', async () => {
      let renamed = false;
      const h = make({
        renamed: () => {
          renamed = true;
        },
      });
      const controller = new AbortController();
      const open = async () =>
        Readable.from(
          (async function* () {
            yield Buffer.from(CONTRACT_BYTES);
            controller.abort();
          })(),
        );
      const sending = send(h.adapter, h.settings, h.secrets, outgoing(open), controller.signal);
      expect(await codeOf(sending)).toBe('CHANNEL_UNREACHABLE');
      expect(renamed).toBe(false);
      expect(await h.remote.names()).toEqual([]);
    });

    it('REQ-ENG-006 AC4 an abort after the rename leaves the send finished', async () => {
      const controller = new AbortController();
      const h = make({
        renamed: async () => {
          controller.abort();
          await new Promise((resolve) => setTimeout(resolve, 20));
        },
      });
      const receipt = await send(h.adapter, h.settings, h.secrets, outgoing(), controller.signal);
      expect(receipt).toMatchObject({ remoteName: NAME, bytes: CONTRACT_BYTES.length });
      expect(await h.remote.read(NAME)).toEqual(CONTRACT_BYTES);
      expect(await h.remote.names()).toEqual([NAME]);
    });

    it('REQ-ENG-003 AC1 gives up on a rename that the remote never answers', async () => {
      const h = make({ renamed: () => new Promise<void>(() => {}) });
      const { code, took } = await abortAfter(50, (signal) =>
        send(h.adapter, h.settings, h.secrets, outgoing(), signal),
      );
      expect(code).toBe('CHANNEL_UNREACHABLE');
      expect(took).toBeLessThan(1_000);
      expect(await h.remote.names()).not.toContain(tempName(NAME));
    });
  });
}

describe('outbound sends without a rename: abort (WP-410)', () => {
  for (const make of [sftpHarness, () => ftpHarness('ftp'), s3Harness]) {
    const h = make();
    it(`REQ-ENG-006 AC2 ${h.adapter.type} leaves no partial file under the final name`, async () => {
      const direct = h.adapter.type === 's3' ? { rename: false } : { supportsRename: false };
      const controller = new AbortController();
      const { file } = stallingFile(NAME, CONTRACT_BYTES, controller);
      const settings = { ...h.settings, ...direct };
      const sending = send(h.adapter, settings, h.secrets, file, controller.signal);
      expect(await codeOf(sending)).toBe('CHANNEL_UNREACHABLE');
      expect(await h.remote.names()).toEqual([]);
    });
  }

  it('REQ-CH-001 AC4 smtp: an abort once the relay has the message leaves the send finished', async () => {
    const controller = new AbortController();
    const stub = await startSmtpStub({ security: 'tls', onMessage: () => controller.abort() });
    cleanups.push(() => stub.close());
    const secrets = { username: 'spur', password: 'pw' };
    const adapter = createSmtpOutboundAdapter(OFF);
    const settings = smtpSettings(stub.port);
    const receipt = await send(adapter, settings, secrets, outgoing(), controller.signal);
    expect(receipt.remoteName).toBe(NAME);
    expect(stub.messages).toHaveLength(1);
  });

  it('REQ-CH-010 AC4 as2: a transfer that started stays sent, one that hangs is given up', async () => {
    const key = `t/${TENANT}/out/2026/12/23/0190a8f0-0000-7000-8000-0000000000a1`;
    const adapterOf = (startSend: () => Promise<string>) =>
      createAs2OutboundAdapter({
        resolveObjectKey: async () => key,
        transport: {
          startSend,
          describeConnector: async (connectorId) => ({ connectorId, isAs2: true }),
        },
      });
    const settings = {
      connectorId: 'c-0123456789abcdef0',
      localProfileId: 'p-0123456789abcdef0',
      partnerProfileId: 'p-0123456789abcdef1',
    };
    const controller = new AbortController();
    const started = adapterOf(async () => {
      controller.abort();
      return 'transfer-1';
    });
    expect(await send(started, settings, {}, outgoing(), controller.signal)).toMatchObject({
      remoteId: 'transfer-1',
    });
    const hanging = adapterOf(() => new Promise<string>(() => {}));
    const { code, took } = await abortAfter(20, (signal) =>
      send(hanging, settings, {}, outgoing(), signal),
    );
    expect(code).toBe('CHANNEL_UNREACHABLE');
    expect(took).toBeLessThan(1_000);
  });

  it('REQ-CH-009 AC4 http-out: an abort after the success status leaves the send finished', async () => {
    const controller = new AbortController();
    const server = createHttpServer((req, res) => {
      req.resume().on('end', () => {
        res.writeHead(200);
        res.write('partial');
        setTimeout(() => controller.abort(), 50);
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    cleanups.push(() => {
      server.closeAllConnections();
      server.close();
    });
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
    const adapter = createHttpOutAdapter({
      clock,
      destinations: { enforce: false, allowedNetworks: [] },
    });
    const settings = { url, auth: { kind: 'none' } };
    const receipt = await send(adapter, settings, {}, outgoing(), controller.signal);
    expect(receipt.remoteName).toBe(NAME);
  });

  it('REQ-CH-009 AC1 http-out: an abort ends the wait between attempts', async () => {
    const server = createHttpServer((req, res) => {
      req.resume().on('end', () => res.writeHead(503).end());
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    cleanups.push(() => {
      server.closeAllConnections();
      server.close();
    });
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
    const settings = { url, auth: { kind: 'none' }, maxRetries: 1, retryDelaySeconds: 30 };
    const { code, took } = await abortAfter(200, (signal) =>
      send(
        createHttpOutAdapter({ clock, destinations: { enforce: false, allowedNetworks: [] } }),
        settings,
        {},
        outgoing(),
        signal,
      ),
    );
    expect(code).toBe('CHANNEL_UNREACHABLE');
    expect(took).toBeLessThan(1_000);
  });
});

describe('abort while the real clients connect (WP-410)', () => {
  const sockets = new Set<Socket>();
  /** Accepts TCP and never answers. */
  async function silentServer(): Promise<number> {
    const server: Server = createServer((socket) => {
      sockets.add(socket);
      socket.on('error', () => {});
      socket.on('close', () => sockets.delete(socket));
      socket.resume();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    cleanups.push(() => {
      for (const socket of sockets) socket.destroy();
      server.close();
    });
    return (server.address() as AddressInfo).port;
  }
  const base = { host: '127.0.0.1', username: 'spur' };
  const ftp = createFtpChannelAdapters(OFF);
  const cases: [string, AnyOutboundAdapter, (port: number) => Record<string, unknown>][] = [
    [
      'sftp',
      createSftpOutboundAdapter(OFF),
      (port) => ({ ...base, port, hostKeys: [MEMORY_FINGERPRINT], outboundPath: '/out' }),
    ],
    ['ftp', ftp.ftpOutbound, (port) => ({ ...base, port, outboundPath: '/out' })],
    ['smtp', createSmtpOutboundAdapter(OFF), smtpSettings],
  ];
  for (const [type, adapter, settings] of cases) {
    it(`REQ-ENG-003 AC1 ${type} stops within a second and closes the socket`, async () => {
      const port = await silentServer();
      const secrets = { username: 'spur', password: 'pw' };
      const { code, took } = await abortAfter(200, (signal) => {
        return send(adapter, settings(port), secrets, outgoing(), signal);
      });
      expect(code).toBe('CHANNEL_UNREACHABLE');
      expect(took).toBeLessThan(1_000);
      await expect.poll(() => sockets.size).toBe(0);
    });
  }
});

describe('send steps (WP-410)', () => {
  const never = new AbortController().signal;

  it('REQ-ENG-003 a step reports its own failure while the signal is quiet', async () => {
    await expect(sendStep(never, () => Promise.reject(new Error('own')))).rejects.toThrow('own');
    await expect(tidyStep(never, () => Promise.reject(new Error('own')))).rejects.toThrow('own');
  });

  it('REQ-ENG-003 a step that is given up releases a late result', async () => {
    const controller = new AbortController();
    let late: Readable | undefined;
    const open = async () => {
      controller.abort();
      await new Promise((resolve) => setTimeout(resolve, STOP_GRACE_MS + 50));
      late = Readable.from(['x']);
      return late;
    };
    expect(await codeOf(openSource(controller.signal, outgoing(open)))).toBe('CHANNEL_UNREACHABLE');
    await expect.poll(() => late?.destroyed).toBe(true);
  });

  it('REQ-ENG-003 a file opened during the grace time is closed again', async () => {
    const controller = new AbortController();
    const source = Readable.from(['x']);
    const open = async () => {
      controller.abort();
      return source;
    };
    expect(await codeOf(openSource(controller.signal, outgoing(open)))).toBe('CHANNEL_UNREACHABLE');
    expect(source.destroyed).toBe(true);
  });
});
